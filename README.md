# AGFI Estimator

Xactremodel-style bidding for AGFI Construction Services — price list from real receipts, rooms → quantities,
markups, permit fees, proposals, Google Drive backup, and every bid tied to a lead in the AGFI Portal 2027.

Live: https://agfiestimator.netlify.app · Version is shown in the sidebar and in the first line of `public/index.html`.

## Files
| Path | What it does |
|---|---|
| `public/index.html` | The whole app |
| `netlify/functions/est-data.js` | Saves all data (`/api/est-data`), refuses saves built on old data |
| `netlify/functions/est-file.js` | Receipt photos uploaded here (`/api/est-file`) |
| `netlify/functions/est-ai.js` | Reads receipts line by line; AI market price ranges (`/api/est-ai`) |
| `netlify/functions/est-leads.js` | Reads/creates portal leads; Sent / Won / Lost → portal (`/api/leads`) |
| `netlify/functions/portal-link.js` | Reads the portal's receipts and photos, read-only (`/api/portal-link`) |
| `netlify/functions/est-gdrive.js` | One Drive folder + Google Doc per bid (`/api/gdrive`) |

## Netlify environment variables
| Name | Value |
|---|---|
| `PORTAL_KEY` | Password for this site (give it to the contractor) |
| `ANTHROPIC_API_KEY` | Same key the portal uses |
| `PORTAL_URL` | `https://agfiportal2027.netlify.app` |
| `PORTAL_PASSWORD` | The portal's `PORTAL_KEY` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Same Google client as the portal |
| `GOOGLE_REDIRECT_URI` | `https://agfiestimator.netlify.app/api/gdrive/callback` — also add it to the Google client's Authorized redirect URIs |
| `RECEIPT_MODEL`, `PRICE_MODEL` | Optional |

## First things to set (Settings page)
Crew wage · minimum job charge · Pinellas / Hillsborough permit markups · your name (each browser) · Connect Google Drive.
