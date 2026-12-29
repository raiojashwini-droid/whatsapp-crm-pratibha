# Meta and Google ad account connections

## How connecting works

1. A workspace admin (or a super admin with a workspace selected) clicks Connect.
2. The provider redirects to the API callback. The callback exchanges nothing; it forwards
   `code` and `state` to the frontend `/ads-connect` page in the URL fragment.
3. The frontend calls `POST /meta-ads/connect/exchange`. The code is exchanged only if the
   signed-in user and workspace are the ones that started the flow. `state` works once, for 15 minutes.
4. The admin picks one account (`POST /meta-ads/connect/confirm`).

One account per platform per workspace, and one workspace per ad account.
Tokens are encrypted with `ENCRYPTION_KEY`. Changing that key means reconnecting.

Disconnect deletes our tokens only. It does not revoke the grant at Meta or Google, because
that would also stop Page lead capture and Google Sheets for the same login.

## Server variables

| Variable | Notes |
| --- | --- |
| `META_APP_ID`, `META_APP_SECRET` | Meta app |
| `META_ADS_REDIRECT_URI` | `<api>/api/v1/lead-sources/meta-ads/oauth/callback`. Not the Page login's `META_OAUTH_REDIRECT_URI` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth web client |
| `GOOGLE_ADS_REDIRECT_URI` | `<api>/api/v1/lead-sources/google-ads/oauth/callback` |
| `ADS_CONNECT_RETURN_URL` | Optional. Default: first `CORS_ORIGINS` entry + `/ads-connect` |
| `ADS_TOKEN_PASTE_ENABLED` | Default `true`. Set `false` after Meta approves the app |

`GOOGLE_ADS_DEVELOPER_TOKEN` is no longer read.

## Provider setup

**Meta:** in the app's Facebook Login settings add the redirect URI. Request `ads_read` and
`ads_management` (Advanced Access needs App Review and Business Verification). Until approved,
only people with a role on the app can connect.

**Google:** enable the Google Ads API in the Cloud project of the OAuth client, add the redirect
URI, add the `https://www.googleapis.com/auth/adwords` scope to the consent screen, and apply for
API access on the Google Ads API overview page in Cloud Console. Test access reaches test accounts only.

## Connections made earlier by pasting a token

They keep working and show as "Connected by token". Connecting through OAuth or disconnecting
removes the pasted ad token. The Facebook Page token and the Google lead-form webhook key stay.

## Deploy and rollback

Migration `0027_ad_connections` only adds two tables and two enum types. Set the variables,
deploy the backend, then the frontend. An old frontend cannot save the conversion feedback toggle
against the new backend, so deploy them close together.

Rollback: redeploy the previous code and leave the tables. Accounts connected through OAuth must
be reconnected on the old code, and a disconnect made on the new code stays disconnected.
