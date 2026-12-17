# SCUCS managed Azure Functions API

Node.js v4 programming model functions for the Azure Static Web Apps deploy.

## Endpoints

- `POST /api/landlord-fund` — Risk Mitigation Fund landlord application (multipart form)

## Local setup

1. Copy `local.settings.json.example` to `local.settings.json` and fill in values.
2. `npm install`
3. `npm start` (requires [Azure Functions Core Tools](https://learn.microsoft.com/azure/azure-functions/functions-run-local))

## Environment variables

See `local.settings.json.example` for the full list (`BLOB_*`, `SMTP_*`). Never commit secrets.
