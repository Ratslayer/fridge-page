import { SignJWT, importPKCS8, createRemoteJWKSet, jwtVerify } from "jose";

const project = "ai-pages-family-fridge";
const db = `projects/${project}/databases/(default)/documents`;
const root = db + "/households/family";
const api = "https://firestore.googleapis.com/v1/";
const oauth = "https://oauth2.googleapis.com/token";
const keys = createRemoteJWKSet(new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"));
let cached;

export async function identity(header) {
  if (!header.startsWith("Bearer ")) return null;
  try {
    const {payload} = await jwtVerify(header.slice(7), keys, {
      issuer: "https://securetoken.google.com/" + project, audience: project, algorithms: ["RS256"]
    });
    if (!payload.sub || !payload.email_verified || payload.firebase?.sign_in_provider !== "google.com" ||
        typeof payload.email !== "string" || payload.email.includes("/")) return null;
    return payload;
  } catch (e) {
    if (e.code === "ERR_JWKS_TIMEOUT" || !e.code) throw e;
    return null;
  }
}

export function readServiceAccount(secret) {
  let account;
  try { account = JSON.parse(secret); }
  catch { return null; }
  if (typeof account?.project_id !== "string" || !account.project_id || typeof account.client_email !== "string" ||
      !account.client_email || typeof account.private_key !== "string" ||
      !account.private_key.startsWith("-----BEGIN PRIVATE KEY-----")) return null;
  return account;
}

async function token(secret) {
  if (cached?.secret === secret && cached.until > Date.now()) return cached.token;
  const account = readServiceAccount(secret);
  if (!account) throw Error("Invalid Fridge Firestore service account");
  const key = await importPKCS8(account.private_key, "RS256");
  const assertion = await new SignJWT({scope:"https://www.googleapis.com/auth/datastore"})
    .setProtectedHeader({alg:"RS256",typ:"JWT",kid:account.private_key_id})
    .setIssuer(account.client_email).setAudience(oauth).setIssuedAt().setExpirationTime("1h").sign(key);
  const response = await fetch(oauth, {method:"POST",body:new URLSearchParams({
    grant_type:"urn:ietf:params:oauth:grant-type:jwt-bearer",assertion
  })});
  if (!response.ok) {
    const error = Error("Google worker sign-in failed: " + response.status);
    if (response.status === 400 || response.status === 401) error.code = "GOOGLE_AUTH_FAILED";
    throw error;
  }
  const result = await response.json();
  cached = {secret,token:result.access_token,until:Date.now() + (result.expires_in - 120) * 1000};
  return cached.token;
}

export const name = (collection, id) => root + "/" + collection + "/" + id;
export const str = stringValue => ({stringValue});
export function create(name, fields) {
  return {update:{name,fields},currentDocument:{exists:false}};
}

export class Store {
  constructor(secret) { this.secret = secret; }
  async request(path, body, allowMissing = false) {
    const res = await fetch(api + path, {method:body === undefined ? "GET" : "POST",
      headers:{Authorization:"Bearer " + await token(this.secret),"Content-Type":"application/json"},
      body:body === undefined ? undefined : JSON.stringify(body)});
    if (allowMissing && res.status === 404) return null;
    if (!res.ok) {
      const code = (await res.json().catch(() => ({}))).error?.status;
      const err = Error("Firestore " + res.status + " " + (code || "request failed"));
      err.code = code;
      throw err;
    }
    return res.json();
  }
  get(collection, id) { return this.request(name(collection,encodeURIComponent(id)),undefined,true); }
  checkAccess() { return this.request(root + "/voicePending?pageSize=1&mask.fieldPaths=received"); }
  commit(writes, transaction) { return this.request(db + ":commit",{writes,transaction}); }
  async oldest() {
    const rows = await this.request(root + ":runQuery",{structuredQuery:{from:[{collectionId:"voicePending"}],
      orderBy:[{field:{fieldPath:"received"},direction:"ASCENDING"}],limit:1}});
    return rows.find(row=>row.document)?.document;
  }
  async history(transaction) {
    const rows = await this.request(root + ":runQuery",{transaction,structuredQuery:{from:[{collectionId:"events"}]}});
    return rows.flatMap(row=>row.document ? [row.document] : []);
  }
  async begin() { return (await this.request(db + ":beginTransaction",{options:{readWrite:{}}})).transaction; }
  rollback(transaction) { return this.request(db + ":rollback",{transaction}); }
}
