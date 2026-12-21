# The app has already verified the checksum, signed bundle, commit and quit consent.
set -eu
pid="$1"
src="$2"
dst="$3"
stage="$4"
backup="$stage/previous.app"
i=0
while kill -0 "$pid" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt 300 ]; then
    echo "Anvil Code did not quit. Installation left unchanged." >&2
    exit 1
  fi
  sleep 0.2
done
if ! /bin/mv "$dst" "$backup"; then
  /usr/bin/open -n "$dst"
  exit 1
fi
if /bin/mv "$src" "$dst"; then
  if /usr/bin/open -n "$dst"; then
    /bin/rm -rf "$stage"
    exit 0
  fi
  /bin/mv "$dst" "$src"
fi
/bin/mv "$backup" "$dst"
/usr/bin/open -n "$dst"
exit 1
