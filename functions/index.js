// TripCost — Cloud Functions לחיבור קבוע ל-Google Drive (כמו בפרויקט הקבלות).
// ה-refresh token נשמר בשרת (secrets/drive ב-Firestore, אוסף שה-Rules חוסמים ללקוחות),
// ולכן אין צורך להתחבר מחדש לדרייב. העלאה, צפייה ומחיקה של קבצים עוברות דרך הפונקציות האלה,
// כך שגם חשבון משותף (למשל בת הזוג) רואה את כל הקבצים בלי שיתוף תיקייה בדרייב.
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { onCall, onRequest, HttpsError } from "firebase-functions/v2/https";
import { setGlobalOptions, logger } from "firebase-functions/v2";
import { defineSecret, defineString } from "firebase-functions/params";
import { OAuth2Client } from "google-auth-library";
import { drive as driveApi } from "@googleapis/drive";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";

initializeApp();
const db = getFirestore();
setGlobalOptions({ region: "europe-west1", maxInstances: 5 });

/* ---------- configuration ---------- */

const CLIENT_ID = defineSecret("GOOGLE_OAUTH_CLIENT_ID");
const CLIENT_SECRET = defineSecret("GOOGLE_OAUTH_CLIENT_SECRET");
const APP_URL = defineString("APP_URL", { default: "https://itairosenblum-hash.github.io/tripcost/" });
const SECRETS = [CLIENT_ID, CLIENT_SECRET];
// קריאת קבלות עם Gemini (כמו בפרויקטים shopping ו-crane)
const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");
const GEMINI_MODEL = defineString("GEMINI_MODEL", { default: "gemini-3.8-flash" });
// מודל גיבוי כשהמודל הראשי עמוס (שגיאת 503)
const GEMINI_FALLBACK_MODEL = defineString("GEMINI_FALLBACK_MODEL", { default: "gemini-flash-latest" });

const ADMIN_EMAIL = "itai.rosenblum@gmail.com";
// אותו שם כמו התיקייה שהאפליקציה יצרה עד היום, כדי שהקבצים הקיימים יישארו במקום אחד
const APP_FOLDER_NAME = "TripCost - קבצים מצורפים";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const MAX_BYTES = 7 * 1024 * 1024;

const DRIVE_SECRET = db.doc("secrets/drive");
const DRIVE_CONFIG = db.doc("config/drive");
const OAUTH_STATE = db.doc("secrets/oauthState");

function projectId() {
  return process.env.GCLOUD_PROJECT || JSON.parse(process.env.FIREBASE_CONFIG || "{}").projectId;
}
const redirectUri = () => `https://europe-west1-${projectId()}.cloudfunctions.net/driveCallback`;
const oauthClient = () => new OAuth2Client(CLIENT_ID.value(), CLIENT_SECRET.value(), redirectUri());

/* ---------- auth ---------- */

function signedInEmail(request) {
  const t = request.auth?.token;
  if (!t?.email || !t.email_verified) throw new HttpsError("unauthenticated", "נדרשת התחברות");
  return t.email.toLowerCase();
}

// מורשים: המנהל, וכל מי שהמנהל שיתף איתו את הנתונים (members במסמך הנתונים שלו)
async function requireAllowed(request) {
  const email = signedInEmail(request);
  if (email === ADMIN_EMAIL) return { email, admin: true };
  const cfg = (await DRIVE_CONFIG.get()).data();
  if (cfg?.ownerUid) {
    const snap = await db.doc(`users/${cfg.ownerUid}/data/state`).get();
    const members = (snap.data()?.members || []).map((e) => String(e).toLowerCase());
    if (members.includes(email)) return { email, admin: false };
  }
  throw new HttpsError("permission-denied", "אין הרשאה לקבצים");
}

async function getDrive() {
  const refreshToken = (await DRIVE_SECRET.get()).data()?.refreshToken;
  if (!refreshToken) throw new HttpsError("failed-precondition", "הדרייב לא מחובר. יש לחבר אותו בתפריט הסנכרון.");
  const client = oauthClient();
  client.setCredentials({ refresh_token: refreshToken });
  return driveApi({ version: "v3", auth: client });
}

// מתרגם שגיאות של Google לשגיאה ברורה ללקוח
function driveError(e, fallback) {
  if (e instanceof HttpsError) return e;
  const msg = String(e?.response?.data?.error || e?.message || "");
  logger.error(fallback, msg);
  if (/invalid_grant/.test(msg)) return new HttpsError("failed-precondition", "ההרשאה לדרייב בוטלה. יש לחבר מחדש בתפריט הסנכרון.");
  if (e?.code === 404 || e?.status === 404) return new HttpsError("not-found", "הקובץ לא נמצא בדרייב");
  return new HttpsError("internal", fallback);
}

/* ---------- helpers ---------- */

function cleanName(s, max = 60) {
  return String(s || "").replace(/[\\/:*?"<>|#%{}~&\n\r\t]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

const isAllowedType = (t) => /^image\//.test(t) || t === "application/pdf";

/* ---------- Drive connection (admin) ---------- */

function allowedReturnUrl(url) {
  const allowed = [
    APP_URL.value(),
    "https://itairosenblum-hash.github.io/tripcost/",
    `https://${projectId()}.web.app/`,
    `https://${projectId()}.firebaseapp.com/`
  ];
  return allowed.find((a) => typeof url === "string" && url.split("#")[0].split("?")[0] === a) || APP_URL.value();
}

export const driveAuthUrl = onCall({ secrets: SECRETS }, async (request) => {
  const email = signedInEmail(request);
  if (email !== ADMIN_EMAIL) throw new HttpsError("permission-denied", "רק המנהל יכול לחבר את הדרייב");
  const state = crypto.randomBytes(24).toString("hex");
  await OAUTH_STATE.set({
    state,
    ownerUid: request.auth.uid,
    returnUrl: allowedReturnUrl(request.data?.returnUrl),
    expiresAt: Date.now() + 10 * 60 * 1000
  });
  const url = oauthClient().generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [DRIVE_SCOPE, "openid", "email"],
    state,
    login_hint: ADMIN_EMAIL
  });
  return { url };
});

export const driveCallback = onRequest({ secrets: SECRETS }, async (req, res) => {
  let returnUrl = APP_URL.value();
  const back = (status) => res.redirect(`${returnUrl}#drive=${status}`);
  try {
    const { code, state, error } = req.query;
    const saved = (await OAUTH_STATE.get()).data();
    if (saved?.returnUrl) returnUrl = allowedReturnUrl(saved.returnUrl);
    if (error) return back("cancelled");

    await OAUTH_STATE.delete();
    if (!saved || saved.state !== state || saved.expiresAt < Date.now() || !code) return back("expired");

    const client = oauthClient();
    const { tokens } = await client.getToken(String(code));
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: CLIENT_ID.value() });
    const email = ticket.getPayload()?.email?.toLowerCase();
    if (email !== ADMIN_EMAIL) return back("wrong-account");
    if (!tokens.refresh_token) return back("no-refresh-token");
    if (!String(tokens.scope || "").includes(DRIVE_SCOPE)) return back("missing-scope");

    client.setCredentials(tokens);
    const drive = driveApi({ version: "v3", auth: client });

    // התיקייה הקיימת (מזוהה לפי מזהה שמור, או לפי השם), ואם אין — יוצרים חדשה
    let folder = null;
    const current = (await DRIVE_CONFIG.get()).data();
    if (current?.folderId) {
      folder = await drive.files.get({ fileId: current.folderId, fields: "id,name,webViewLink,trashed" })
        .then((r) => (r.data.trashed ? null : r.data)).catch(() => null);
    }
    if (!folder) {
      const q = `name='${APP_FOLDER_NAME.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
      const found = await drive.files.list({ q, fields: "files(id,name,webViewLink)", pageSize: 1 }).catch(() => null);
      folder = found?.data?.files?.[0] || null;
    }
    if (!folder) {
      folder = (await drive.files.create({
        requestBody: { name: APP_FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" },
        fields: "id,name,webViewLink"
      })).data;
    }

    await DRIVE_SECRET.set({ refreshToken: tokens.refresh_token, email, connectedAt: FieldValue.serverTimestamp() });
    await DRIVE_CONFIG.set({
      connected: true,
      email,
      ownerUid: saved.ownerUid || current?.ownerUid || null,
      folderId: folder.id,
      folderName: folder.name,
      folderLink: folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`,
      connectedAt: FieldValue.serverTimestamp()
    });
    return back("connected");
  } catch (e) {
    logger.error("drive callback failed", e);
    return back("error");
  }
});

export const driveStatus = onCall(async (request) => {
  const email = signedInEmail(request);
  const cfg = (await DRIVE_CONFIG.get()).data() || {};
  return {
    connected: !!cfg.connected,
    email: cfg.email || null,
    isAdmin: email === ADMIN_EMAIL,
    folderLink: email === ADMIN_EMAIL ? (cfg.folderLink || null) : null
  };
});

/* ---------- files ---------- */

export const uploadAttachment = onCall({ secrets: SECRETS, timeoutSeconds: 120, memory: "512MiB" }, async (request) => {
  await requireAllowed(request);
  const { data, mimeType, name, tripName, item } = request.data || {};
  const type = String(mimeType || "");
  if (!isAllowedType(type)) throw new HttpsError("invalid-argument", `סוג קובץ לא נתמך: ${type}`);
  const buffer = Buffer.from(String(data || ""), "base64");
  if (!buffer.length) throw new HttpsError("invalid-argument", "קובץ ריק");
  if (buffer.length > MAX_BYTES) throw new HttpsError("invalid-argument", "הקובץ גדול מדי (עד 7MB)");

  const cfg = (await DRIVE_CONFIG.get()).data();
  if (!cfg?.folderId) throw new HttpsError("failed-precondition", "הדרייב לא מחובר. יש לחבר אותו בתפריט הסנכרון.");

  const fileName = [cleanName(tripName, 40), cleanName(item, 40), cleanName(name, 80) || "קובץ"].filter(Boolean).join(" - ");
  try {
    const drive = await getDrive();
    const res = await drive.files.create({
      requestBody: { name: fileName, parents: [cfg.folderId] },
      media: { mimeType: type, body: Readable.from(buffer) },
      fields: "id,webViewLink"
    });
    return { driveId: res.data.id, driveUrl: res.data.webViewLink || null };
  } catch (e) {
    throw driveError(e, "ההעלאה לדרייב נכשלה");
  }
});

export const getAttachment = onCall({ secrets: SECRETS, memory: "512MiB", timeoutSeconds: 120 }, async (request) => {
  await requireAllowed(request);
  const driveId = String(request.data?.driveId || "");
  if (!/^[\w-]{10,}$/.test(driveId)) throw new HttpsError("invalid-argument", "מזהה קובץ לא תקין");
  try {
    const drive = await getDrive();
    const meta = await drive.files.get({ fileId: driveId, fields: "name,mimeType,size,trashed" });
    if (meta.data.trashed) throw new HttpsError("not-found", "הקובץ נמחק מהדרייב");
    if (Number(meta.data.size) > 25 * 1024 * 1024) throw new HttpsError("failed-precondition", "הקובץ גדול מדי לתצוגה");
    const res = await drive.files.get({ fileId: driveId, alt: "media" }, { responseType: "arraybuffer" });
    return {
      name: meta.data.name,
      mimeType: meta.data.mimeType,
      data: Buffer.from(res.data).toString("base64")
    };
  } catch (e) {
    throw driveError(e, "טעינת הקובץ נכשלה");
  }
});

export const removeAttachment = onCall({ secrets: SECRETS }, async (request) => {
  await requireAllowed(request);
  const driveId = String(request.data?.driveId || "");
  if (!/^[\w-]{10,}$/.test(driveId)) throw new HttpsError("invalid-argument", "מזהה קובץ לא תקין");
  try {
    const drive = await getDrive();
    await drive.files.update({ fileId: driveId, requestBody: { trashed: true } });
    return { ok: true };
  } catch (e) {
    throw driveError(e, "מחיקת הקובץ נכשלה");
  }
});

/* ---------- Gemini call with retries (shared by receipt and ticket scanning) ---------- */
// עומס זמני אצל Gemini (503/429) — מנסים שוב, ואז עוברים למודל הגיבוי. מכסה שנגמרה — אין טעם לנסות שוב
async function askGemini({ parts, instructions, schema, what, temperature = 0, thinking = ThinkingLevel.LOW }) {
  const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY.value(), httpOptions: { timeout: 120000 } });
  const ask = (model) => ai.models.generateContent({
    model,
    contents: [{ role: "user", parts }],
    config: {
      systemInstruction: instructions,
      responseMimeType: "application/json",
      responseSchema: schema,
      temperature,
      // קריאת מסמך לא דורשת חשיבה ארוכה; ברירת המחדל של המודל איטית מדי
      thinkingConfig: { thinkingLevel: thinking }
    }
  });
  const quota = (e) => /exceeded your current quota|billing/i.test(String(e?.message || ""));
  const busy = (e) => !quota(e) && /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand/i.test(String(e?.status || "") + " " + String(e?.message || ""));
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const primary = GEMINI_MODEL.value();
  const fallback = GEMINI_FALLBACK_MODEL.value();
  const plan = [[primary, 0], [primary, 2000], [primary, 5000], [fallback, 0], [fallback, 4000]];
  let lastErr;
  for (let i = 0; i < plan.length; i++) {
    const [model, wait] = plan[i];
    if (wait) await sleep(wait);
    try {
      const r = JSON.parse((await ask(model)).text);
      Object.defineProperty(r, "__model", { value: model, enumerable: false });
      return r;
    } catch (e) {
      lastErr = e;
      logger.warn("gemini attempt failed", { what, model, message: String(e?.message || e).slice(0, 300) });
      if (quota(e)) break;
      if (!busy(e) && model === primary) i = plan.findIndex(([m]) => m === fallback) - 1;
    }
  }
  logger.error(`gemini ${what} scan failed`, lastErr?.message || lastErr);
  const msg = String(lastErr?.message || lastErr?.cause?.message || "");
  if (quota(lastErr)) throw new HttpsError("resource-exhausted", "מכסת השימוש ב-AI נגמרה. בינתיים אפשר למלא ידנית.");
  throw new HttpsError("unavailable", busy(lastErr)
    ? "שירות ה-AI עמוס כרגע. נסו שוב בעוד דקה או מלאו ידנית."
    : /timeout|aborted/i.test(msg) ? "הסריקה לקחה יותר מדי זמן. נסו שוב או מלאו ידנית." : "הסריקה נכשלה. אפשר למלא את הפרטים ידנית.");
}

/* ---------- receipt scanning (Gemini) ---------- */
// (GEMINI_API_KEY מגיע מ-Secret בריפו ומסונכרן בפריסה)
// הפונקציה רק קוראת את הקבלה ומחזירה שדות לטופס ההוצאה — לא שומרת כלום.
// הקובץ עצמו נשמר בדרייב כרגיל דרך uploadAttachment כשהמשתמש שומר את ההוצאה.

const SCAN_INSTRUCTIONS = `You extract structured data from a receipt, invoice, booking confirmation or card-charge slip for a family trip expense tracker.
Documents may be in any language (Hebrew, English, German, Italian, Thai, Japanese...). Write Hebrew output text, keeping brand and place names in their original Latin letters.
Rules:
- vendor: the business / company name as printed (hotel, airline, restaurant, shop, car rental). Drop legal suffixes like GmbH, Ltd, בע"מ, S.p.A. unless part of the brand.
- description: 2-5 Hebrew words saying what was bought, only if it adds something beyond the vendor (for example "3 לילות", "השכרת רכב", "ארוחת ערב", "כרטיסי כניסה"). null otherwise.
- isCredit: true when the document is a refund or credit — money returned to the customer (credit note, refund receipt, זיכוי, החזר, cancellation refund, Gutschrift, Erstattung, rimborso, nota di credito, a minus / credit line on a card statement). false for a normal purchase or charge.
- amount: the total actually paid / charged including tax and tip, in the document's own currency, as a number. Ignore subtotals and VAT lines. For a credit, the size of the refund as a POSITIVE number.
- currency: ISO 4217 code of that amount. € = EUR, $ = USD (unless the country makes it clearly CAD/AUD), £ = GBP, ₪ / ש"ח / NIS = ILS, ¥ = JPY, ฿ = THB, ₺ = TRY, CHF / Fr = CHF, zł / PLN = PLN.
- date: the purchase / transaction date, YYYY-MM-DD. For a hotel use the stay's check-in date. Many countries print day first (DD/MM/YY, DD.MM.YYYY); US documents print month first.
- chargeDate: YYYY-MM-DD of the actual card charge (מועד חיוב / תאריך חיוב / charge date / debit date) ONLY if printed separately from the purchase date, else null.
- paymentMethod: "card" for a credit/debit card or Apple/Google Pay, "cash" for cash, "other" for bank transfer, Bit, PayPal and the like, null if not shown.
- paid: true if the document shows the amount was paid (a receipt, a charge slip, "paid", "שולם"). false for a quote, a reservation without payment, or "pay at property". null if unclear.
- chargedAmountILS: if the document also shows the amount charged in Israeli shekels (an Israeli card slip, a dynamic currency conversion line, "סכום חיוב בש\"ח"), that ILS number, else null. Positive for credits too.
- exchangeRate: ONLY a conversion rate to ILS explicitly printed on the document (שער / exchange rate / Kurs), else null. Never use your own knowledge of exchange rates.
- categoryId: exactly one of the category ids given, by what was bought. Flights and car rentals share one category. Taxis, trains, fuel, parking and public transport go under transport. Restaurants, cafes and supermarkets go under food. Clothing, shoes, cosmetics, perfume and toiletries go under the clothing and cosmetics category.
- notes: one short Hebrew line with details worth keeping (number of nights, number of people, reservation or order number), or null.
- Use null for anything not on the document. Never invent dates or amounts.
- confidence: 0 to 1 per field, honest. Use below 0.7 when the text is blurry, cut off, handwritten or ambiguous.`;

const SCAN_FIELDS = ["vendor", "description", "isCredit", "amount", "currency", "date", "chargeDate", "paymentMethod", "paid",
  "chargedAmountILS", "exchangeRate", "categoryId", "notes"];

const SCAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    vendor: { type: Type.STRING, nullable: true },
    description: { type: Type.STRING, nullable: true },
    isCredit: { type: Type.BOOLEAN },
    amount: { type: Type.NUMBER, nullable: true },
    currency: { type: Type.STRING, nullable: true },
    date: { type: Type.STRING, nullable: true, description: "YYYY-MM-DD" },
    chargeDate: { type: Type.STRING, nullable: true, description: "YYYY-MM-DD" },
    paymentMethod: { type: Type.STRING, nullable: true, enum: ["card", "cash", "other"] },
    paid: { type: Type.BOOLEAN, nullable: true },
    chargedAmountILS: { type: Type.NUMBER, nullable: true },
    exchangeRate: { type: Type.NUMBER, nullable: true },
    categoryId: { type: Type.STRING },
    notes: { type: Type.STRING, nullable: true },
    confidence: {
      type: Type.OBJECT,
      properties: Object.fromEntries(["vendor", "amount", "currency", "date", "categoryId"].map((f) => [f, { type: Type.NUMBER }]))
    }
  },
  required: [...SCAN_FIELDS, "confidence"],
  propertyOrdering: [...SCAN_FIELDS, "confidence"]
};

const validDate = (v) => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(s + "T00:00:00Z");
  return Number.isFinite(t) ? s : null;
};
const posNum = (v, max = 1e8) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v < max ? v : null);
// סכומים של זיכוי מגיעים לפעמים במינוס — שומרים את הגודל, והסימן עובר ב-isCredit
const absNum = (v, max) => posNum(typeof v === "number" ? Math.abs(v) : v, max);
const creditOf = (r) => r?.isCredit === true || (typeof r?.amount === "number" && r.amount < 0);
const cleanStr = (v, max = 120) => {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s && s !== "null" ? s.slice(0, max) : null;
};

// כמה קבצים יחד: הם יכולים להיות מסמכים של אותו חיוב (חשבונית + ספח אשראי) — נספר פעם אחת,
// או חיובים נפרדים — מסוכמים לעסקה אחת. ה-AI רק מפרט את החיובים, הסכימה נעשית כאן בקוד.
const MULTI_SCAN_INSTRUCTIONS = `${SCAN_INSTRUCTIONS}

SEVERAL FILES: you got more than one file, all to be saved as ONE expense.
- First decide which files describe the SAME payment (an invoice and its card slip, a booking confirmation and its receipt, two photos or pages of the same receipt). Such duplicates are ONE charge — never count them twice.
- Different payments (two installments, a deposit and the balance, two separate receipts) are separate charges.
- A refund or credit for an earlier payment is its own entry with isCredit true (its amount positive). Do not drop it and do not subtract it yourself.
- charges: one entry per distinct payment, in date order. isCredit / amount / currency / date / chargeDate / chargedAmountILS / exchangeRate follow the same rules as above, per charge. label: 1-4 Hebrew words telling the charges apart ("מקדמה", "יתרה", "לילה ראשון"), or null.
- A deposit that is already included in a final invoice total is NOT a separate charge: list the final total once.
- vendor / description / categoryId / paymentMethod / paid / notes describe the expense as a whole. paid is true only if every charge was paid.
- notes: do not repeat the per-charge amounts; they are listed separately.`;

const CHARGE_FIELDS = ["label", "isCredit", "amount", "currency", "date", "chargeDate", "chargedAmountILS", "exchangeRate"];
const MULTI_FIELDS = ["vendor", "description", "charges", "paymentMethod", "paid", "categoryId", "notes"];
const MULTI_SCAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    vendor: SCAN_SCHEMA.properties.vendor,
    description: SCAN_SCHEMA.properties.description,
    charges: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          label: { type: Type.STRING, nullable: true },
          isCredit: { type: Type.BOOLEAN },
          amount: { type: Type.NUMBER, nullable: true },
          currency: { type: Type.STRING, nullable: true },
          date: { type: Type.STRING, nullable: true, description: "YYYY-MM-DD" },
          chargeDate: { type: Type.STRING, nullable: true, description: "YYYY-MM-DD" },
          chargedAmountILS: { type: Type.NUMBER, nullable: true },
          exchangeRate: { type: Type.NUMBER, nullable: true }
        },
        required: CHARGE_FIELDS,
        propertyOrdering: CHARGE_FIELDS
      }
    },
    paymentMethod: SCAN_SCHEMA.properties.paymentMethod,
    paid: SCAN_SCHEMA.properties.paid,
    categoryId: SCAN_SCHEMA.properties.categoryId,
    notes: SCAN_SCHEMA.properties.notes,
    confidence: SCAN_SCHEMA.properties.confidence
  },
  required: [...MULTI_FIELDS, "confidence"],
  propertyOrdering: [...MULTI_FIELDS, "confidence"]
};

const MAX_SCAN_FILES = 8;
const MAX_SCAN_TOTAL = 14 * 1024 * 1024;
const cleanCurrency = (v) => (typeof v === "string" && /^[A-Z]{3}$/.test(v.trim().toUpperCase()) ? v.trim().toUpperCase() : null);
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

// חיוב אחד אחרי ניקוי: שער שלא הודפס מחושב מהסכום בש"ח אם יש
function cleanCharge(c) {
  const currency = cleanCurrency(c?.currency);
  const amount = absNum(c?.amount);
  const chargedAmountILS = absNum(c?.chargedAmountILS);
  let exchangeRate = posNum(c?.exchangeRate, 1000);
  let rateSource = exchangeRate ? "printed" : null;
  if (!exchangeRate && currency && currency !== "ILS" && amount && chargedAmountILS) {
    exchangeRate = round(chargedAmountILS / amount, 4);
    rateSource = "computed";
  }
  if (currency === "ILS") { exchangeRate = null; rateSource = null; }
  return {
    label: cleanStr(c?.label, 30),
    isCredit: creditOf(c),
    amount, currency,
    date: validDate(c?.date),
    chargeDate: validDate(c?.chargeDate),
    chargedAmountILS, exchangeRate, rateSource
  };
}
// הסכום בש"ח של חיוב, אם אפשר לדעת אותו מהמסמך עצמו
const chargeILS = (c) => c.currency === "ILS" ? c.amount : c.chargedAmountILS || (c.exchangeRate ? round(c.amount * c.exchangeRate) : null);

// מאחד את החיובים לשדות של הוצאה אחת (סכום, מטבע, שער, תאריכים)
function combineCharges(charges) {
  const list = charges.filter((c) => c.amount);
  const dates = list.map((c) => c.date).filter(Boolean).sort();
  const chargeDates = list.map((c) => c.chargeDate).filter(Boolean).sort();
  const out = {
    amount: null, currency: null, chargedAmountILS: null, exchangeRate: null, rateSource: null,
    date: dates[0] || null,                        // תחילת העסקה
    chargeDate: chargeDates[chargeDates.length - 1] || null, // החיוב האחרון
    isCredit: false,
    mixed: false
  };
  // זיכויים יורדים מהסכום; אם בסוף יצא במינוס — זו עסקת זיכוי
  const sg = (c) => (c.isCredit ? -1 : 1);
  const net = (vals) => {
    const v = round(vals.reduce((s, x) => s + x, 0));
    if (v < 0) out.isCredit = true;
    return Math.abs(v);
  };
  if (!list.length) return out;
  if (list.length === 1) return { ...out, ...list[0], label: undefined, mixed: false };
  const currencies = [...new Set(list.map((c) => c.currency || "?"))];
  const ils = list.map(chargeILS);
  const allILS = ils.every((v) => v);
  if (currencies.length === 1 && currencies[0] !== "?") {
    out.currency = currencies[0];
    out.amount = net(list.map((c) => sg(c) * c.amount));
    if (out.currency !== "ILS" && out.amount) {
      if (list.every((c) => c.chargedAmountILS)) {
        out.chargedAmountILS = Math.abs(round(list.reduce((s, c) => s + sg(c) * c.chargedAmountILS, 0)));
        out.exchangeRate = round(out.chargedAmountILS / out.amount, 4); // שער משוקלל
        out.rateSource = "computed";
      } else if (list.every((c) => c.exchangeRate) && new Set(list.map((c) => c.exchangeRate)).size === 1) {
        out.exchangeRate = list[0].exchangeRate;
        out.rateSource = list[0].rateSource;
      }
    }
  } else if (allILS) {
    // מטבעות שונים, אבל לכל חיוב ידוע הסכום בש"ח — מסכמים בשקלים
    out.currency = "ILS";
    out.amount = net(ils.map((v, i) => sg(list[i]) * v));
  } else {
    out.mixed = true; // האפליקציה תמיר לפי שער היום של כל חיוב
  }
  return out;
}

export const scanReceipt = onCall({ secrets: [GEMINI_API_KEY], timeoutSeconds: 300, memory: "1GiB" }, async (request) => {
  await requireAllowed(request);
  const { data, mimeType, files, categories, tripName, tripStart } = request.data || {};
  // קובץ אחד (data/mimeType, כמו בגרסאות הקודמות) או כמה (files)
  const list = Array.isArray(files) && files.length ? files.slice(0, MAX_SCAN_FILES) : [{ data, mimeType }];
  const multi = list.length > 1;
  let total = 0;
  const fileParts = list.map((f, i) => {
    const type = String(f?.mimeType || "");
    const n = multi ? ` ${i + 1}` : "";
    if (!isAllowedType(type)) throw new HttpsError("invalid-argument", `סוג קובץ לא נתמך: ${type}`);
    const buffer = Buffer.from(String(f?.data || ""), "base64");
    if (buffer.length < 100) throw new HttpsError("invalid-argument", `הקובץ${n} ריק`);
    if (buffer.length > MAX_BYTES) throw new HttpsError("invalid-argument", `הקובץ${n} גדול מדי (עד 7MB)`);
    total += buffer.length;
    return { inlineData: { mimeType: type, data: buffer.toString("base64") } };
  });
  if (total > MAX_SCAN_TOTAL) throw new HttpsError("invalid-argument", "הקבצים יחד גדולים מדי (עד 14MB)");

  // הקטגוריות מגיעות מהאפליקציה כדי שהתשובה תתאים בדיוק לרשימה שלה
  const cats = (Array.isArray(categories) ? categories : []).map((c) => cleanStr(c, 40)).filter(Boolean).slice(0, 30);
  if (!cats.length) cats.push("שונות");
  const ids = cats.map((_, i) => `c${i}`);
  const context = [
    "Categories (id: name):",
    ...cats.map((c, i) => `- c${i}: ${c}`),
    tripName ? `\nTrip: ${cleanStr(tripName, 60)}` : "",
    validDate(tripStart) ? `Trip starts ${tripStart}. Use it to resolve ambiguous or two-digit years.` : "",
    `Today is ${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" })}.`
  ].filter(Boolean).join("\n");

  const schema = structuredClone(multi ? MULTI_SCAN_SCHEMA : SCAN_SCHEMA);
  schema.properties.categoryId.enum = ids;

  const r = await askGemini({
    parts: [...fileParts, { text: (multi ? `${fileParts.length} files attached.\n` : "") + context }],
    instructions: multi ? MULTI_SCAN_INSTRUCTIONS : SCAN_INSTRUCTIONS,
    schema,
    what: "receipt"
  });
  const usedModel = r.__model;
  const vendor = cleanStr(r.vendor, 60);
  const description = cleanStr(r.description, 40);
  const catIndex = ids.indexOf(r.categoryId);
  const common = {
    model: usedModel,
    vendor,
    item: [vendor, description].filter(Boolean).join(" · ") || null,
    paymentMethod: ["card", "cash", "other"].includes(r.paymentMethod) ? r.paymentMethod : null,
    paid: typeof r.paid === "boolean" ? r.paid : null,
    category: catIndex >= 0 ? cats[catIndex] : null,
    notes: cleanStr(r.notes, 160),
    confidence: r.confidence && typeof r.confidence === "object" ? r.confidence : {}
  };

  if (multi) {
    const charges = (Array.isArray(r.charges) ? r.charges : []).slice(0, 12).map(cleanCharge).filter((c) => c.amount);
    const combined = combineCharges(charges);
    delete combined.label;
    return { ...common, ...combined, files: fileParts.length, charges };
  }

  // ניקוי ובדיקות סבירות
  const currency = typeof r.currency === "string" && /^[A-Z]{3}$/.test(r.currency.trim().toUpperCase()) ? r.currency.trim().toUpperCase() : null;
  const amount = absNum(r.amount);
  const chargedAmountILS = absNum(r.chargedAmountILS);
  let exchangeRate = posNum(r.exchangeRate, 1000);
  // שער שלא הודפס אבל אפשר לחשב: סכום בש"ח חלקי הסכום במטבע המקורי
  let rateSource = exchangeRate ? "printed" : null;
  if (!exchangeRate && currency && currency !== "ILS" && amount && chargedAmountILS) {
    exchangeRate = Math.round((chargedAmountILS / amount) * 10000) / 10000;
    rateSource = "computed";
  }
  if (currency === "ILS") { exchangeRate = null; rateSource = null; }

  return {
    ...common,
    isCredit: creditOf(r),
    amount,
    currency,
    date: validDate(r.date),
    chargeDate: validDate(r.chargeDate),
    chargedAmountILS,
    exchangeRate,
    rateSource
  };
});

/* ---------- flight ticket scanning (Gemini) ---------- */
// בפתיחת טיול: מעלים כרטיסי טיסה / אישור הזמנה (אחד או כמה קבצים), ומקבלים מספרי טיסה, תאריכים ושעות
// הלוך וחזור ומספר הזמנה, למילוי טופס הטיול. גם כאן לא נשמר כלום בשרת.

const TICKET_INSTRUCTIONS = `You read airline tickets, e-tickets, boarding passes and flight booking confirmations for a family trip planner.
You may get several files that belong to the same trip (for example a separate ticket for each direction, or one per passenger). Combine them into one round trip.
Documents may be in any language. Write Hebrew output text, keeping airline, city and airport names in their original Latin letters.
Rules:
- outbound: the flight(s) leaving home at the start of the trip; return: the flight(s) coming back home at the end. Home is usually Israel (TLV / Tel Aviv / Ben Gurion). If the itinerary is one-way, return is null.
- flightNumber: airline code + number with no space, like LY321, W62327, 6H895. For a connection list every leg in order joined with " + " (LY5 + A3 900).
- departDate / departTime: the takeoff of the FIRST leg of that direction. arriveDate / arriveTime: the landing of the LAST leg of that direction.
- Times are the LOCAL times printed on the document at that airport, 24-hour HH:MM. Convert 2:30 PM to 14:30. Never convert between time zones.
- Dates YYYY-MM-DD, always with a 4-digit year and nothing else (no time, no weekday). If the document prints a date without a year (05NOV, 5 Nov), still return the date: take the year from elsewhere on the document, or the nearest future year. Read the date from the flight line itself, not the booking/issue date. Many documents print day first (05/11/26, 05NOV); US documents print month first. If the landing is marked +1 or is past midnight, the arrival date is the next day.
- from / to: IATA airport codes of the first departure and the final arrival of that direction (TLV, LCA, TBS...).
- bookingRef: the reservation / booking / PNR / confirmation code (usually 5-7 letters and digits, called מספר הזמנה, Booking reference, PNR, Record locator, Confirmation number). NOT the 13-digit e-ticket number. If the two directions have different codes, join them with " / " in outbound-then-return order.
- destination: the main destination city or country in Hebrew (לרנקה, טביליסי, יוון), from where the outbound flight lands.
- passengers: number of distinct passenger names seen, or null.
- Use null for anything not on the documents. Never invent flight numbers, dates or times.
- confidence: 0 to 1 per field, honest. Below 0.7 when the text is blurry, cut off or ambiguous.`;

const LEG_SCHEMA = {
  type: Type.OBJECT,
  nullable: true,
  properties: {
    flightNumber: { type: Type.STRING, nullable: true },
    departDate: { type: Type.STRING, nullable: true, description: "YYYY-MM-DD" },
    departTime: { type: Type.STRING, nullable: true, description: "HH:MM 24h local" },
    arriveDate: { type: Type.STRING, nullable: true, description: "YYYY-MM-DD" },
    arriveTime: { type: Type.STRING, nullable: true, description: "HH:MM 24h local" },
    from: { type: Type.STRING, nullable: true },
    to: { type: Type.STRING, nullable: true }
  },
  required: ["flightNumber", "departDate", "departTime", "arriveDate", "arriveTime", "from", "to"],
  propertyOrdering: ["flightNumber", "departDate", "departTime", "arriveDate", "arriveTime", "from", "to"]
};
const CONF_FIELDS = ["outboundFlight", "outboundDepart", "outboundArrive", "returnFlight", "returnDepart", "returnArrive", "bookingRef"];
const TICKET_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    outbound: LEG_SCHEMA,
    return: LEG_SCHEMA,
    bookingRef: { type: Type.STRING, nullable: true },
    destination: { type: Type.STRING, nullable: true },
    airline: { type: Type.STRING, nullable: true },
    passengers: { type: Type.INTEGER, nullable: true },
    confidence: {
      type: Type.OBJECT,
      properties: Object.fromEntries(CONF_FIELDS.map((f) => [f, { type: Type.NUMBER }]))
    }
  },
  required: ["outbound", "return", "bookingRef", "destination", "airline", "passengers", "confidence"],
  propertyOrdering: ["outbound", "return", "bookingRef", "destination", "airline", "passengers", "confidence"]
};

const validTime = (v) => {
  const m = typeof v === "string" ? v.trim().match(/^(\d{1,2}):(\d{2})$/) : null;
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return m[1].padStart(2, "0") + ":" + m[2];
};
const cleanFlight = (v) => {
  const s = cleanStr(v, 60);
  return s ? s.toUpperCase().replace(/\s*\+\s*/g, " + ").replace(/\s*\/\s*/g, " / ") : null;
};
// תאריך מכרטיס: מקבלים גם פורמטים שהמודל מחזיר לפעמים במקום YYYY-MM-DD
// (2027-3-5, 2027-03-05T10:00, 05/03/2027, 05.03.27, 05MAR27, 5 Mar 2027, 05MAR בלי שנה).
const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const ticketDate = (v) => {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "";
  if (!s) return null;
  const today = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" }) + "T00:00:00Z");
  const fullYear = (y) => (y == null ? null : y < 100 ? 2000 + y : y);
  const build = (y, mo, d) => {
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
    if (y == null){
      // בלי שנה: המועד הקרוב הבא (טיסות בדרך כלל בעתיד), עם חודשיים אחורה לטיול שכבר התחיל
      y = today.getUTCFullYear();
      if (Date.UTC(y, mo - 1, d) < today.getTime() - 60 * 864e5) y++;
    }
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCMonth() !== mo - 1) return null;
    return dt.toISOString().slice(0, 10);
  };
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return build(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?$/))) return build(fullYear(m[3] ? +m[3] : null), +m[2], +m[1]);
  if ((m = s.match(/^(\d{1,2})\s*([A-Z]{3})[A-Z]*\.?\s*,?\s*(\d{2,4})?$/)) && MONTHS[m[2]]) return build(fullYear(m[3] ? +m[3] : null), MONTHS[m[2]], +m[1]);
  if ((m = s.match(/^([A-Z]{3})[A-Z]*\.?\s*(\d{1,2}),?\s*(\d{2,4})?$/)) && MONTHS[m[1]]) return build(fullYear(m[3] ? +m[3] : null), MONTHS[m[1]], +m[2]);
  return null;
};
const cleanIata = (v) => (typeof v === "string" && /^[A-Za-z]{3}$/.test(v.trim()) ? v.trim().toUpperCase() : null);
const cleanLeg = (l) => {
  if (!l || typeof l !== "object") return null;
  const leg = {
    flightNumber: cleanFlight(l.flightNumber),
    departDate: ticketDate(l.departDate),
    departTime: validTime(l.departTime),
    arriveDate: ticketDate(l.arriveDate),
    arriveTime: validTime(l.arriveTime),
    from: cleanIata(l.from),
    to: cleanIata(l.to)
  };
  // נחיתה "לפני" ההמראה באותו יום בלי תאריך נפרד = כנראה מעבר חצות; משאירים לאדם לבדוק
  return Object.values(leg).some(Boolean) ? leg : null;
};

const MAX_TICKET_FILES = 4;
const MAX_TICKET_TOTAL = 14 * 1024 * 1024;

export const scanTickets = onCall({ secrets: [GEMINI_API_KEY], timeoutSeconds: 300, memory: "1GiB" }, async (request) => {
  await requireAllowed(request);
  const { files, tripName } = request.data || {};
  const list = Array.isArray(files) ? files.slice(0, MAX_TICKET_FILES) : [];
  if (!list.length) throw new HttpsError("invalid-argument", "לא נבחרו קבצים");
  let total = 0;
  const parts = list.map((f, i) => {
    const type = String(f?.mimeType || "");
    if (!isAllowedType(type)) throw new HttpsError("invalid-argument", `סוג קובץ לא נתמך: ${type}`);
    const buffer = Buffer.from(String(f?.data || ""), "base64");
    if (buffer.length < 100) throw new HttpsError("invalid-argument", `קובץ ${i + 1} ריק`);
    if (buffer.length > MAX_BYTES) throw new HttpsError("invalid-argument", `קובץ ${i + 1} גדול מדי (עד 7MB)`);
    total += buffer.length;
    return { inlineData: { mimeType: type, data: buffer.toString("base64") } };
  });
  if (total > MAX_TICKET_TOTAL) throw new HttpsError("invalid-argument", "הקבצים יחד גדולים מדי (עד 14MB)");

  const context = [
    `${parts.length} file(s) attached.`,
    tripName ? `Trip name so far: ${cleanStr(tripName, 60)}` : "",
    `Today is ${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" })}. Use it to resolve two-digit or missing years (flights are usually in the future).`
  ].filter(Boolean).join("\n");

  const r = await askGemini({ parts: [...parts, { text: context }], instructions: TICKET_INSTRUCTIONS, schema: TICKET_SCHEMA, what: "ticket" });

  console.log("scanTickets raw legs", JSON.stringify({ outbound: r.outbound, return: r.return }));
  const outbound = cleanLeg(r.outbound);
  const ret = cleanLeg(r.return);
  const bookingRef = cleanStr(r.bookingRef, 40);
  return {
    model: r.__model,
    outbound,
    return: ret,
    bookingRef: bookingRef ? bookingRef.toUpperCase() : null,
    destination: cleanStr(r.destination, 30),
    airline: cleanStr(r.airline, 40),
    passengers: Number.isInteger(r.passengers) && r.passengers > 0 && r.passengers < 20 ? r.passengers : null,
    confidence: r.confidence && typeof r.confidence === "object" ? r.confidence : {}
  };
});

/* ---------- trip story: smart insights (Gemini) ---------- */
// מקבל סיכום מחושב של הטיול ורשימת הוצאות מקוצרת, ומחזיר תובנות בעברית לסטורי הטיול.
// כל המספרים הבסיסיים מחושבים באפליקציה; ה-AI מוצא דפוסים והשוואות מעניינות. לא נשמר כלום בשרת.

const INSIGHTS_INSTRUCTIONS = `You write the "smart insights" slides of a Spotify-Wrapped-style story that summarizes a family trip's expenses, for an Israeli user of a Hebrew trip-expense app.

You get JSON: trip name, dates, number of days, precomputed totals (in ILS, ₪), totals per category, per day and per payment method, per-currency totals, and a list of expenses (date, item name, category, amount in ₪, original currency and amount, payment method, short note, how many people shared it). Amounts in ₪ are net (after refunds and shares paid back); negative amounts are credits.

Write 5 insights (4 if the data is thin, at least 3). Each insight is one story slide:
- emoji: one fitting emoji.
- title: 2-5 Hebrew words, a catchy headline.
- highlight: the hero figure of the slide, very short (max 14 characters), e.g. "₪1,240", "17 פעמים", "38%", "פי 3". Use the ₪ sign before amounts and thousands separators.
- text: one or two short Hebrew sentences (max 150 characters) that explain the highlight in a fun, warm, personal tone, addressing the travellers in plural ("אתם", "הוצאתם").

What makes a good insight — look for real patterns in THIS data:
- Recurring items (e.g. how many times they bought coffee, ice cream, taxis) and what they cost together.
- Fun equivalences built only from their own data ("על אוכל הוצאתם כמו 3 לילות במלון").
- Rhythm of the trip: first half vs second half, the quietest day, weekend vs weekdays, spending streaks.
- Cash vs card, shared expenses, credits/refunds that saved money, currency mix.
- Surprising small categories, the single cheapest or most frequent purchase, the most expensive meal.
Do NOT repeat what other slides already show: the overall total, the daily average, the top category share, and the single biggest expense.

Accuracy rules:
- Every number must follow from the data. Prefer the precomputed totals; when you add up items, do it carefully. Never invent places, people or facts that are not in the data. Item names may be in Hebrew or English; you may group obvious variants (e.g. "קפה", "coffee", "Starbucks") but say what you grouped only if needed.
- Round amounts to whole shekels. Use Hebrew, natural spoken style, no English words unless they are item names.

Also give each insight a "photoQuery": an English search term for a real photo that fits that insight, to be looked up on Wikipedia/Wikimedia Commons — a specific landmark, dish, drink, vehicle or object of the destination (e.g. "Pastel de nata", "Lisbon tram 28", "Belém Tower"). Prefer things that appear in the expenses. Use a different subject for each insight. Use an empty string when nothing fits.
Also write "destination": the trip's main destination in English as "City, Country" (or "Country" for a multi-city trip), inferred from the trip name and the expenses; empty string if unclear.

Also write "tagline": one short, playful Hebrew sentence (max 70 characters) that sums up the trip's spending personality, for the closing slide (e.g. "טיול של אוכל טוב ומוניות בלילה").`;

const INSIGHTS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    tagline: { type: Type.STRING },
    destination: { type: Type.STRING },
    insights: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          emoji: { type: Type.STRING },
          title: { type: Type.STRING },
          highlight: { type: Type.STRING },
          text: { type: Type.STRING },
          photoQuery: { type: Type.STRING }
        },
        required: ["emoji", "title", "highlight", "text", "photoQuery"]
      }
    }
  },
  required: ["tagline", "insights"]
};

export const tripInsights = onCall({ secrets: [GEMINI_API_KEY], timeoutSeconds: 180, memory: "512MiB" }, async (request) => {
  await requireAllowed(request);
  const summary = request.data?.summary;
  if (!summary || typeof summary !== "object") throw new HttpsError("invalid-argument", "חסרים נתוני הטיול");
  const json = JSON.stringify(summary);
  if (json.length > 200000) throw new HttpsError("invalid-argument", "יותר מדי נתונים");
  if (!Array.isArray(summary.expenses) || !summary.expenses.length) throw new HttpsError("invalid-argument", "אין הוצאות בטיול");

  const r = await askGemini({
    parts: [{ text: json }],
    instructions: INSIGHTS_INSTRUCTIONS,
    schema: INSIGHTS_SCHEMA,
    what: "insights",
    temperature: 0.8,
    thinking: ThinkingLevel.MEDIUM
  });
  const insights = (Array.isArray(r.insights) ? r.insights : []).map((i) => ({
    emoji: cleanStr(i?.emoji, 8) || "✨",
    title: cleanStr(i?.title, 40),
    highlight: cleanStr(i?.highlight, 18),
    text: cleanStr(i?.text, 200),
    photoQuery: cleanStr(i?.photoQuery, 60) || ""
  })).filter((i) => i.title && i.text).slice(0, 6);
  if (!insights.length) throw new HttpsError("internal", "לא נוצרו תובנות");
  return { model: r.__model, tagline: cleanStr(r.tagline, 90), destination: cleanStr(r.destination, 60) || "", insights };
});

/* ---------- trip story: shareable link ---------- */
// הסטורי נשמר כ"תמונת מצב" של הנתונים המסוכמים בלבד (בלי רשימת ההוצאות המלאה) ב-sharedStories/{id}.
// כתיבה רק למורשים; קריאה פתוחה לכל מי שיש לו את הקישור (מזהה אקראי שאי אפשר לנחש). הלקוחות לא ניגשים לאוסף ישירות.
const SHARED_STORIES = db.collection("sharedStories");
const validStoryId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{20,40}$/.test(id);

export const saveStoryLink = onCall(async (request) => {
  const { email } = await requireAllowed(request);
  const { id, tripId, snapshot } = request.data || {};
  if (!snapshot || typeof snapshot !== "object") throw new HttpsError("invalid-argument", "חסרים נתוני הסטורי");
  const json = JSON.stringify(snapshot);
  if (json.length > 300000) throw new HttpsError("invalid-argument", "הסטורי גדול מדי");
  const storyId = validStoryId(id) ? id : crypto.randomBytes(18).toString("base64url");
  const ref = SHARED_STORIES.doc(storyId);
  const prev = await ref.get();
  await ref.set({
    snapshot: json,
    tripId: cleanStr(tripId, 80),
    updatedBy: email,
    updatedAt: FieldValue.serverTimestamp(),
    ...(prev.exists ? {} : { createdBy: email, createdAt: FieldValue.serverTimestamp() })
  }, { merge: true });
  return { id: storyId };
});

export const getSharedStory = onCall(async (request) => {
  const id = request.data?.id;
  if (!validStoryId(id)) throw new HttpsError("not-found", "הקישור לא תקין");
  const snap = await SHARED_STORIES.doc(id).get();
  if (!snap.exists) throw new HttpsError("not-found", "הסטורי לא נמצא או שהקישור בוטל");
  return { snapshot: JSON.parse(snap.data().snapshot) };
});

export const deleteStoryLink = onCall(async (request) => {
  await requireAllowed(request);
  const id = request.data?.id;
  if (!validStoryId(id)) throw new HttpsError("invalid-argument", "מזהה לא תקין");
  await SHARED_STORIES.doc(id).delete();
  return { ok: true };
});
