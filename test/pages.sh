T="${1:?usage: pages.sh <token> <crm-origin>}"; B="${2:?usage: pages.sh <token> <crm-origin>}"
H="authorization: Bearer $T"
id() { curl -s -m30 -H "$H" "$B/api/v1/$1?limit=1" | python3 -c "import json,sys;d=json.load(sys.stdin)['data'];print((d.get('records') or [{}])[0].get('id',''))"; }
TID=$(id tasks); LID=$(id leads); DID=$(id deals); CID=$(id contacts); OID=$(id organizations); PID=$(id projects); BID=$(id billing)
PAGES="/ /?scope=team /attendance /my-tasks /tasks /tasks/board /tasks/repeating /tasks/new /projects /calendar /content-calendar /team /timeline /reports /sales /inbox /leads /leads/board /leads/follow-ups /leads/intake /deals /deals/board /contacts /organizations /billing /settings /settings/general /settings/members /settings/workflows /settings/profile /tasks/$TID /leads/$LID /deals/$DID /contacts/$CID /organizations/$OID /projects/$PID"
for p in $PAGES; do
  case "$p" in */) ;; esac
  [ "${p%/}" = "$p" ] || [ "$p" = "/" ] || continue
  r=""
  for i in 1 2 3 4; do r="$r $(curl -s -o /dev/null -m40 -w '%{time_starttransfer},%{time_total},%{size_download},%{http_code}' -H "$H" "$B$p")"; done
  echo "$p|$r"
done
