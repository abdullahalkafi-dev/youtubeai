#!/usr/bin/env bash
# Answer the questions of tools/shots.mjs, or a job's asks/ (LLM_BY_HAND), with the Codex command line tool, signed in
# with a ChatGPT subscription (no API key is passed on). Usage: src/tools/answer.sh <folder of .txt/.jpg> [how many at once]
cd "$1" || exit 1
one() {
  k="${1%.txt}"
  [ -s "$k.json" ] && return 0
  img=(); [ -s "$k.jpg" ] && img=(-i "$k.jpg")
  env -u OPENAI_API_KEY timeout 900 codex exec -m gpt-6.2-sol -c model_reasoning_effort=medium --skip-git-repo-check -s read-only "${img[@]}" -o "$k.json" - < "$1" > "$k.log" 2>&1
  if ! grep -q '{' "$k.json" 2>/dev/null; then rm -f "$k.json"; echo "no answer for $k: $(tail -c 200 "$k.log")"; fi
}
export -f one
ls ./*.txt | xargs -P "${2:-4}" -I{} bash -c 'one "$@"' _ {}
echo "$(ls ./*.json 2>/dev/null | wc -l) of $(ls ./*.txt | wc -l) questions answered"
