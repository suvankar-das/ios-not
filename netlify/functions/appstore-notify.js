/**
 * Netlify Function: App Store Server Notifications V2 (ASSN V2)
 * Endpoint:
 *   https://<site>.netlify.app/.netlify/functions/appstore-notify
 *
 * Folder structure expected:
 *   /certs/AppleRootCA-G3.cer (and optionally G2)
 *   /config/appstore.js
 *   /netlify/functions/appstore-notify.js
 */

import fs from "fs";
import path from "path";
import {
  SignedDataVerifier,
  Environment,
} from "@apple/app-store-server-library";
import { APPSTORE_CONFIG } from "../../config/appstore.js";

// ---------- Helpers: robust cert dir resolver (works with Netlify bundling) ----------
function resolveCertDir() {
  // After included_files, these certs will be present inside function bundle
  return path.resolve(__dirname, "certs");
}

function loadAppleRootCAs() {
  const certDir = resolveCertDir();
  let files = [];

  try {
    files = fs
      .readdirSync(certDir)
      .filter((f) => f.toLowerCase().endsWith(".cer"));
  } catch (e) {
    throw new Error(
      `Cannot read cert directory: ${certDir}. Ensure you have /certs/*.cer in repo.`,
    );
  }

  if (!files.length) {
    throw new Error(
      `No .cer files found in ${certDir}. Add Apple Root CA certs.`,
    );
  }

  return files.map((f) => fs.readFileSync(path.join(certDir, f)));
}

// ---------- Config (codebase-driven) ----------
const BUNDLE_ID = APPSTORE_CONFIG?.bundleId;
const APP_APPLE_ID = Number(APPSTORE_CONFIG?.appAppleId || 0);

if (!BUNDLE_ID) {
  // This will appear in Netlify logs if misconfigured
  console.warn(
    "APPSTORE_CONFIG.bundleId is missing. Set it in config/appstore.js",
  );
}

// ---------- Verifiers ----------
const appleRootCAs = loadAppleRootCAs();
const enableOnlineChecks = true;

// Sandbox verifier (appAppleId not required)
const sandboxVerifier = new SignedDataVerifier(
  appleRootCAs,
  enableOnlineChecks,
  Environment.SANDBOX,
  BUNDLE_ID,
);

// Production verifier (appAppleId required)
const prodVerifier = new SignedDataVerifier(
  appleRootCAs,
  enableOnlineChecks,
  Environment.PRODUCTION,
  BUNDLE_ID,
  APP_APPLE_ID,
);

// ---------- Main handler ----------
export async function handler(event) {
  try {
    if (event.httpMethod !== "POST") {
      return { statusCode: 405, body: "Method Not Allowed" };
    }

    // Parse request body
    let body = null;
    try {
      body = event.body ? JSON.parse(event.body) : null;
    } catch {
      return {
        statusCode: 400,
        body: JSON.stringify({ ok: false, error: "invalid JSON body" }),
      };
    }

    const signedPayload = body?.signedPayload;
    if (!signedPayload) {
      return {
        statusCode: 400,
        body: JSON.stringify({ ok: false, error: "missing signedPayload" }),
      };
    }

    // Verify + decode notification (try PROD first, fallback SANDBOX)
    let decoded;
    try {
      decoded = await prodVerifier.verifyAndDecodeNotification(signedPayload);
    } catch {
      decoded =
        await sandboxVerifier.verifyAndDecodeNotification(signedPayload);
    }

    // Basic fields
    const env = decoded?.data?.environment || decoded?.environment || "UNKNOWN";

    const notificationType = decoded.notificationType;
    const subtype = decoded.subtype;

    // Decode nested signedTransactionInfo / signedRenewalInfo for useful IDs/dates
    const verifier = env === "PROD" ? prodVerifier : sandboxVerifier;

    const signedTx = decoded.data?.signedTransactionInfo;
    const signedRenewal = decoded.data?.signedRenewalInfo;

    const tx = signedTx
      ? await verifier.verifyAndDecodeTransaction(signedTx)
      : null;
    const renewal = signedRenewal
      ? await verifier.verifyAndDecodeRenewalInfo(signedRenewal)
      : null;

    // Log for debugging (Netlify Functions logs)
    console.log("ASSN_V2_RECEIVED", {
      env,
      notificationType,
      subtype,
      bundleId: decoded.data?.bundleId,
      productId: tx?.productId,
      originalTransactionId: tx?.originalTransactionId,
      transactionId: tx?.transactionId,
      expiresDate: tx?.expiresDate,
      revocationDate: tx?.revocationDate,
      cancellationDate: tx?.cancellationDate,
      autoRenewStatus: renewal?.autoRenewStatus,
      txData: tx,
      renewalData: renewal,
    });

    // ACK (Apple expects 2xx quickly)
    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    console.error("ASSN verify/decode failed:", err?.message || err, err);
    return { statusCode: 401, body: JSON.stringify({ ok: false }) };
  }
}
