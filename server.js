const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 4001);
const RISK_API_URL =
  process.env.RISK_API_URL || "http://localhost:4002/api/risk-assessment";

const API_LOG_FILE = path.join(__dirname, "api_logs");
const THIRD_PARTY_LOG_FILE = path.join(__dirname, "third_party_api_logs");

for (const filePath of [API_LOG_FILE, THIRD_PARTY_LOG_FILE]) {
  fs.closeSync(fs.openSync(filePath, "a"));
}

function appendLog(filePath, record) {
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function fullUrl(req) {
  const host = req.headers.host || `localhost:${PORT}`;
  return `http://${host}${req.url}`;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json"
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let rawBody = "";

    req.on("data", chunk => {
      rawBody += chunk;
    });

    req.on("end", () => {
      if (!rawBody.trim()) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(rawBody));
      } catch (error) {
        reject(new Error("Request body must be valid JSON."));
      }
    });

    req.on("error", reject);
  });
}

async function parseFetchResponse(response) {
  const text = await response.text();

  if (!text) {
    return {};
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw_response: text };
  }
}

async function callThirdPartyApi(url, requestData) {
  let responseData;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(requestData)
    });

    const body = await parseFetchResponse(response);
    responseData = response.ok
      ? body
      : {
        status_code: response.status,
        body
      };

    appendLog(THIRD_PARTY_LOG_FILE, {
      url,
      request_data: requestData,
      response_data: responseData
    });

    return {
      ok: response.ok,
      status: response.status,
      data: body
    };
  } catch (error) {
    responseData = {
      error: error.message
    };

    appendLog(THIRD_PARTY_LOG_FILE, {
      url,
      request_data: requestData,
      response_data: responseData
    });

    return {
      ok: false,
      status: 0,
      data: responseData
    };
  }
}

function asNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asBoolean(value) {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    return ["true", "yes", "on", "1"].includes(value.toLowerCase());
  }

  return Boolean(value);
}

function parseConditions(value) {
  if (Array.isArray(value)) {
    return value.map(condition => String(condition).trim()).filter(Boolean);
  }

  if (typeof value === "string") {
    return value
      .split(",")
      .map(condition => condition.trim())
      .filter(Boolean);
  }

  return [];
}

function validatePolicyApplication(requestData) {
  const errors = [];
  const age = requestData.age;
  const sumInsured = requestData.sum_insured;
  const coverageType = requestData.coverage_type;

  if (age < 18 || age > 75) {
    errors.push({
      field: "age",
      message: "age must be between 18 and 75."
    });
  }

  if (sumInsured < 100000) {
    errors.push({
      field: "sum_insured",
      message: "sum_insured must be at least 100000."
    });
  }

  return errors;
}

function normalizeApplication(requestData) {
  return {
    applicant_name:
      String(requestData.applicant_name || requestData.applicantName || "Applicant").trim() ||
      "Applicant",
    age: asNumber(requestData.age, 35),
    annual_income: asNumber(requestData.annual_income, 900000),
    coverage_type: String(requestData.coverage_type || "health").toLowerCase(),
    sum_insured: asNumber(requestData.sum_insured, 500000),
    deductible: asNumber(requestData.deductible, 10000),
    smoker: asBoolean(requestData.smoker),
    pre_existing_conditions: parseConditions(requestData.pre_existing_conditions)
  };
}

function buildRecommendation(riskTier) {
  if (riskTier === "high") {
    return "Manual underwriting review required before binding the policy.";
  }

  if (riskTier === "moderate") {
    return "Quote is available with standard underwriting checks.";
  }

  return "Quote is eligible for straight-through processing.";
}

async function handlePolicyApplication(req, res) {
  let requestData = {};
  let responseData = {};
  let statusCode = 200;

  try {
    requestData = await readJsonBody(req);
    const validationErrors = validatePolicyApplication(requestData);

    if (validationErrors.length > 0) {
      statusCode = 400;
      responseData = {
        status: "validation_failed",
        message: "Policy application validation failed.",
        errors: validationErrors
      };
    } else {
      const application = normalizeApplication(requestData);
      const applicationId = `app_${crypto.randomUUID().slice(0, 8)}`;

      const riskRequest = {
        application_id: applicationId,
        applicant: {
          name: application.applicant_name,
          age: application.age,
          annual_income: application.annual_income,
          smoker: application.smoker,
          pre_existing_conditions: application.pre_existing_conditions
        },
        coverage: {
          type: application.coverage_type,
          sum_insured: application.sum_insured,
          deductible: application.deductible
        }
      };

      const riskResponse = await callThirdPartyApi(RISK_API_URL, riskRequest);

      if (!riskResponse.ok) {
        statusCode = 502;
        responseData = {
          application_id: applicationId,
          status: "risk_assessment_failed",
          message: "Policy intake could not complete risk assessment.",
          downstream_response: riskResponse.data
        };
      } else {
        const riskTier = riskResponse.data.risk_tier;

        responseData = {
          application_id: applicationId,
          status: "quote_ready",
          applicant_name: application.applicant_name,
          recommendation: buildRecommendation(riskTier),
          risk_assessment: {
            risk_score: riskResponse.data.risk_score,
            risk_tier: riskTier,
            underwriting_notes: riskResponse.data.underwriting_notes
          },
          pricing: riskResponse.data.pricing,
          next_step:
            riskTier === "high"
              ? "Send to senior underwriter."
              : "Share quote with customer for acceptance."
        };
      }
    }
  } catch (error) {
    statusCode = error.message.includes("valid JSON") ? 400 : 500;
    responseData = {
      status: "error",
      message: error.message
    };
  }

  appendLog(API_LOG_FILE, {
    url: fullUrl(req),
    request_data: requestData,
    response_data: responseData
  });

  sendJson(res, statusCode, responseData);
}

function handleHealth(req, res) {
  const responseData = {
    service: "PolicyIntakeAPI",
    status: "ok",
    downstream_api: RISK_API_URL
  };

  appendLog(API_LOG_FILE, {
    url: fullUrl(req),
    request_data: {},
    response_data: responseData
  });

  sendJson(res, 200, responseData);
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    res.end();
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    handleHealth(req, res);
    return;
  }

  if (req.method === "POST" && req.url === "/api/policy-applications") {
    handlePolicyApplication(req, res);
    return;
  }

  sendJson(res, 404, {
    status: "not_found",
    message: "Use POST /api/policy-applications."
  });
});

server.listen(PORT, () => {
  console.log(`PolicyIntakeAPI running on http://localhost:${PORT}`);
});
