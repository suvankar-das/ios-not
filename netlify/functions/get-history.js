import {
  AppStoreServerAPIClient,
  Environment as ApiEnv,
} from "@apple/app-store-server-library";

/**
 * GET /.netlify/functions/get-history?otid=<originalTransactionId>&env=sandbox|prod
 *
 * Requires Netlify env vars:
 *  - APPLE_ISSUER_ID
 *  - APPLE_KEY_ID
 *  - APPLE_BUNDLE_ID
 *  - APPLE_P8_BASE64   (base64 of .p8 content)
 */

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var: ${name}`);
  return v;
}

function makeClient(isProd) {
  const issuerId = requireEnv("APPLE_ISSUER_ID");
  const keyId = requireEnv("APPLE_KEY_ID");
  const bundleId = requireEnv("APPLE_BUNDLE_ID");
  const p8b64 = requireEnv("APPLE_P8_BASE64");

  const encodedKey = Buffer.from(p8b64, "base64");

  return new AppStoreServerAPIClient(
    encodedKey,
    keyId,
    issuerId,
    bundleId,
    isProd ? ApiEnv.PRODUCTION : ApiEnv.SANDBOX,
  );
}

/**
 * Fetch full transaction history with pagination.
 * The Apple library supports revision/hasMore paging.
 * We keep it defensive because library versions vary.
 */
async function fetchAllSignedTransactions(client, originalTransactionId) {
  const signed = [];
  let revision = null;

  for (let page = 0; page < 10; page++) {
    const request = revision ? { revision } : {};

    console.log("[DEBUG] History call START", {
      page,
      originalTransactionId,
      revision,
      request,
    });

    let resp;
    try {
      resp = await client.getTransactionHistory(originalTransactionId, request);
    } catch (err) {
      console.error("[DEBUG] History call FAILED", {
        page,
        message: err?.message,
        httpStatusCode: err?.httpStatusCode,
        apiError: err?.apiError,
        errorMessage: err?.errorMessage,
        full: err,
      });
      throw err; // rethrow to outer catch
    }

    console.log("[DEBUG] History call RESPONSE", {
      page,
      hasResp: !!resp,
      hasMore: resp?.hasMore,
      revisionFromResp: resp?.revision,
      signedCount: resp?.signedTransactions?.length,
      respKeys: resp ? Object.keys(resp) : null,
    });

    if (Array.isArray(resp?.signedTransactions)) {
      signed.push(...resp.signedTransactions);
    }

    if (!resp?.hasMore || !resp?.revision) {
      console.log("[DEBUG] Pagination END", { page });
      break;
    }

    revision = resp.revision;
  }

  return signed;
}

export async function handler(event) {
  try {
    if (event.httpMethod !== "GET") {
      return { statusCode: 405, body: "Method Not Allowed" };
    }

    const otid = event.queryStringParameters?.otid;
    if (!otid) {
      return {
        statusCode: 400,
        body: JSON.stringify({ ok: false, error: "missing otid" }),
      };
    }

    const envParam = (
      event.queryStringParameters?.env || "sandbox"
    ).toLowerCase();
    const isProd = envParam === "prod" || envParam === "production";

    const client = makeClient(isProd);

    const signedTransactions = await fetchAllSignedTransactions(client, otid);

    // If you ONLY want an array of IDs, you must decode each signed transaction.
    // That requires SignedDataVerifier + Apple Root CAs (like your notify function).
    // For now we return signed transactions (Apple-signed JWS strings) plus a simple index array.
    return {
      statusCode: 200,
      body: JSON.stringify({
        ok: true,
        env: isProd ? "PRODUCTION" : "SANDBOX",
        originalTransactionId: otid,
        count: signedTransactions.length,
        signedTransactions, // keep as-is; you can decode later
      }),
    };
  } catch (e) {
    console.error("GET_HISTORY_FAILED", {
      message: e?.message,
      httpStatusCode: e?.httpStatusCode,
      apiError: e?.apiError,
      errorMessage: e?.errorMessage,
      full: e,
    });

    return {
      statusCode: 500,
      body: JSON.stringify({ ok: false, error: e?.message || String(e) }),
    };
  }
}
