const { app } = require("@azure/functions");
const { BlobServiceClient } = require("@azure/storage-blob");
const nodemailer = require("nodemailer");
const { randomUUID } = require("crypto");
const path = require("path");

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([".pdf", ".jpg", ".jpeg", ".png", ".doc", ".docx"]);
const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

const REQUIRED_FIELDS = [
  "landlord_name",
  "contact_person",
  "phone",
  "email",
  "mailing_address",
  "property_address",
  "county",
  "property_type",
  "bedrooms",
  "bathrooms",
  "monthly_rent",
  "occupancy_status",
  "tenant_name",
  "amount_requested",
  "circumstances",
  "certification",
];

/**
 * @param {import("@azure/functions").HttpRequest} request
 */
async function parseFormData(request) {
  const formData = await request.formData();
  /** @type {Record<string, string | string[]>} */
  const fields = {};
  /** @type {Array<{ fieldName: string, fileName: string, mimeType: string, buffer: Buffer }>} */
  const files = [];

  for (const [key, value] of formData.entries()) {
    if (typeof value === "string") {
      if (Object.prototype.hasOwnProperty.call(fields, key)) {
        const existing = fields[key];
        fields[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
      } else {
        fields[key] = value;
      }
      continue;
    }

    const fileName = value.name || "upload";
    if (!fileName || fileName === "blob") {
      // Skip empty file inputs browsers sometimes send.
      const size = typeof value.size === "number" ? value.size : 0;
      if (size === 0) continue;
    }

    const buffer = Buffer.from(await value.arrayBuffer());
    if (buffer.length === 0) continue;

    files.push({
      fieldName: key,
      fileName,
      mimeType: value.type || "application/octet-stream",
      buffer,
    });
  }

  return { fields, files };
}

/**
 * @param {Record<string, string | string[]>} fields
 * @returns {string[]}
 */
function getRequestTypes(fields) {
  const raw = fields.request_types;
  if (!raw) return [];
  return (Array.isArray(raw) ? raw : [raw]).map((v) => String(v).trim()).filter(Boolean);
}

/**
 * @param {Record<string, string | string[]>} fields
 * @returns {string[]}
 */
function validateFields(fields) {
  const errors = [];

  for (const name of REQUIRED_FIELDS) {
    const value = fields[name];
    const text = Array.isArray(value) ? value.join(" ").trim() : String(value || "").trim();
    if (!text) {
      errors.push(`Missing required field: ${name}`);
    }
  }

  if (getRequestTypes(fields).length === 0) {
    errors.push("Select at least one request type (request_types).");
  }

  return errors;
}

/**
 * @param {Array<{ fieldName: string, fileName: string, mimeType: string, buffer: Buffer }>} files
 * @returns {string[]}
 */
function validateFiles(files) {
  const errors = [];
  let total = 0;

  for (const file of files) {
    const ext = path.extname(file.fileName || "").toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      errors.push(
        `File "${file.fileName}" has an unsupported type. Allowed: PDF, JPG, JPEG, PNG, DOC, DOCX.`,
      );
    } else if (file.mimeType && !ALLOWED_MIME_TYPES.has(file.mimeType) && file.mimeType !== "application/octet-stream") {
      errors.push(`File "${file.fileName}" has an unsupported MIME type (${file.mimeType}).`);
    }

    if (file.buffer.length > MAX_FILE_BYTES) {
      errors.push(`File "${file.fileName}" exceeds the 10 MB per-file limit.`);
    }

    total += file.buffer.length;
  }

  if (total > MAX_TOTAL_BYTES) {
    errors.push("Total upload size exceeds the 25 MB limit.");
  }

  return errors;
}

/**
 * @param {string} connectionString
 * @param {string} containerName
 */
async function getContainerClient(connectionString, containerName) {
  const blobServiceClient = BlobServiceClient.fromConnectionString(connectionString);
  const containerClient = blobServiceClient.getContainerClient(containerName);
  await containerClient.createIfNotExists();
  return containerClient;
}

/**
 * @param {import("@azure/storage-blob").ContainerClient} containerClient
 * @param {string} blobPath
 * @param {Buffer|string} data
 * @param {string} contentType
 */
async function uploadBlob(containerClient, blobPath, data, contentType) {
  const blockBlobClient = containerClient.getBlockBlobClient(blobPath);
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  await blockBlobClient.uploadData(buffer, {
    blobHTTPHeaders: { blobContentType: contentType },
  });
  return blobPath;
}

/**
 * @param {Record<string, string | string[]>} fields
 * @param {string} submissionId
 * @param {string[]} blobPaths
 */
function buildEmailText(fields, submissionId, blobPaths) {
  const lines = [
    "A new Risk Mitigation Fund landlord application was submitted.",
    "",
    `Submission ID: ${submissionId}`,
    "",
    "Submitted fields:",
  ];

  for (const [key, value] of Object.entries(fields)) {
    if (key === "_gotcha") continue;
    const display = Array.isArray(value) ? value.join(", ") : String(value);
    lines.push(`- ${key}: ${display}`);
  }

  lines.push("");
  if (blobPaths.length > 0) {
    lines.push("Private blob paths (not public links):");
    for (const blobPath of blobPaths) {
      lines.push(`- ${blobPath}`);
    }
  } else {
    lines.push("No files were uploaded with this submission.");
  }

  return lines.join("\n");
}

/**
 * @param {Record<string, string | string[]>} fields
 * @param {string} submissionId
 * @param {string[]} blobPaths
 */
async function sendNotificationEmail(fields, submissionId, blobPaths) {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || "587");
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM;
  const to = process.env.SMTP_TO || "landlordfund@scucs.org";

  if (!host || !from || !to) {
    throw new Error("SMTP is not configured. Set SMTP_HOST, SMTP_FROM, and SMTP_TO.");
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: user && pass ? { user, pass } : undefined,
  });

  await transporter.sendMail({
    from,
    to,
    subject: `Risk Mitigation Fund Application (${submissionId})`,
    text: buildEmailText(fields, submissionId, blobPaths),
  });
}

/**
 * @param {number} status
 * @param {Record<string, unknown>} body
 */
function jsonResponse(status, body) {
  return {
    status,
    headers: {
      "Content-Type": "application/json",
    },
    jsonBody: body,
  };
}

app.http("landlord-fund", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "landlord-fund",
  handler: async (request, context) => {
    try {
      const contentType = request.headers.get("content-type") || "";
      if (!contentType.toLowerCase().includes("multipart/form-data")) {
        return jsonResponse(400, {
          ok: false,
          error: "Content-Type must be multipart/form-data.",
        });
      }

      const { fields, files } = await parseFormData(request);

      const honeypot = Array.isArray(fields._gotcha) ? fields._gotcha.join("") : fields._gotcha;
      if (typeof honeypot === "string" && honeypot.trim() !== "") {
        context.log("Honeypot triggered; ignoring submission.");
        return jsonResponse(200, { ok: true });
      }

      const fieldErrors = validateFields(fields);
      const fileErrors = validateFiles(files);
      const errors = [...fieldErrors, ...fileErrors];
      if (errors.length > 0) {
        return jsonResponse(400, { ok: false, error: errors.join(" "), errors });
      }

      const connectionString = process.env.BLOB_CONNECTION_STRING;
      if (!connectionString) {
        context.error("BLOB_CONNECTION_STRING is not configured.");
        return jsonResponse(500, {
          ok: false,
          error: "Storage is not configured. Please try again later or email landlordfund@scucs.org.",
        });
      }

      const containerName = process.env.BLOB_CONTAINER_NAME || "landlord-fund-submissions";
      const submissionId = randomUUID();
      const datePrefix = new Date().toISOString().slice(0, 10);
      const folder = `${datePrefix}/${submissionId}`;

      const containerClient = await getContainerClient(connectionString, containerName);
      /** @type {string[]} */
      const blobPaths = [];

      for (const file of files) {
        const safeName = path.basename(file.fileName).replace(/[^\w.\-()+ ]+/g, "_");
        const blobPath = `${folder}/${file.fieldName}/${safeName}`;
        await uploadBlob(containerClient, blobPath, file.buffer, file.mimeType);
        blobPaths.push(blobPath);
      }

      const record = {
        id: submissionId,
        submittedAt: new Date().toISOString(),
        fields,
        files: blobPaths.map((blobPath, index) => ({
          fieldName: files[index].fieldName,
          fileName: files[index].fileName,
          mimeType: files[index].mimeType,
          size: files[index].buffer.length,
          blobPath,
        })),
      };

      const submissionPath = `${folder}/submission.json`;
      await uploadBlob(
        containerClient,
        submissionPath,
        JSON.stringify(record, null, 2),
        "application/json",
      );

      try {
        await sendNotificationEmail(fields, submissionId, blobPaths);
      } catch (emailError) {
        // Submission is already safely stored in private blob storage.
        // Return success so the applicant is not prompted to resubmit.
        context.error("Failed to send notification email after successful save", emailError);
      }

      return jsonResponse(200, { ok: true, id: submissionId });
    } catch (error) {
      context.error("landlord-fund submission failed", error);
      return jsonResponse(500, {
        ok: false,
        error: "We could not process your application. Please try again or email landlordfund@scucs.org.",
      });
    }
  },
});
