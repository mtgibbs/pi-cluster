"""Replace every secret value found under a secrets dir with *** in stdin -> stdout.
Multiline values are scrubbed whole AND per line (an ansible diff can print one line of a key).
Values shorter than 6 chars are skipped (they would shred ordinary words); that floor is noted in the README."""
import os
import sys

MIN = 6


def values(root):
    out = set()
    for dirpath, _, files in os.walk(root):
        for name in files:
            try:
                with open(os.path.join(dirpath, name), encoding="utf-8", errors="replace") as fh:
                    data = fh.read()
            except OSError:
                continue
            data = data.strip("\n")
            if len(data) >= MIN:
                out.add(data)
            for line in data.splitlines():
                line = line.strip()
                if len(line) >= MIN:
                    out.add(line)
    return sorted(out, key=len, reverse=True)


def main():
    secrets = values(sys.argv[1]) if len(sys.argv) > 1 else []
    text = sys.stdin.read()
    for s in secrets:
        text = text.replace(s, "***")
    sys.stdout.write(text)


if __name__ == "__main__":
    main()
