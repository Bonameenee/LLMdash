#!/bin/bash
# LLM-dash: aggiornamento lanciato da llm-dash-update.service (gira come root).
# Tutto dentro main(): bash legge la funzione intera prima di eseguirla,
# quindi il git pull può modificare questo file senza rompere l'esecuzione.
main() {
  set -u
  local DIR=/opt/paddock-dash STATE=/var/lib/llm-dash
  local LOG=$STATE/update.log
  rm -f "$STATE/req/update-request"
  {
    echo "=== $(date '+%F %T') aggiornamento richiesto"
    local before after
    before=$(git -C "$DIR" rev-parse --short HEAD)
    if git -C "$DIR" pull --ff-only; then
      after=$(git -C "$DIR" rev-parse --short HEAD)
      if ! cmp -s "$DIR/paddock-dash.service" /etc/systemd/system/paddock-dash.service; then
        cp "$DIR/paddock-dash.service" /etc/systemd/system/paddock-dash.service
        systemctl daemon-reload
        echo "paddock-dash.service aggiornato"
      fi
      if [ "$before" != "$after" ]; then
        systemctl restart paddock-dash && echo "OK: $before -> $after, dashboard riavviata"
      else
        echo "OK: già aggiornata ($after), nessun riavvio"
      fi
    else
      echo "ERRORE: git pull fallito, niente riavvio"
    fi
  } >> "$LOG" 2>&1
  tail -n 300 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  git -C "$DIR" log -1 --format='%h %s (%cd)' --date=format:'%d/%m %H:%M' > "$STATE/commit"
  chmod 644 "$LOG" "$STATE/commit"
}
main "$@"
