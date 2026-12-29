# Runs a program in a made-up terminal and types an answer to one question, the way a person would.
# Its output stays as it is, and what the terminal shows goes to this program's stderr.
# Usage: python3 terminal.py <text the question starts with> <answer> <program> [arguments]
import fcntl, os, pty, struct, subprocess, sys, termios

question, answer, program = sys.argv[1].encode(), sys.argv[2].encode(), sys.argv[3:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 400, 0, 0))
child = subprocess.Popen(program, stdin=slave, stderr=slave)
os.close(slave)
seen = b""
while True:
    try:
        got = os.read(master, 65536)
    except OSError:  # Linux says it like this when the program is done.
        break
    if not got:
        break
    sys.stderr.buffer.write(got)
    sys.stderr.buffer.flush()
    seen += got
    at = seen.find(question)
    if at >= 0 and b"(y/n)" in seen[at:]:
        seen = b""
        os.write(master, answer + b"\r")
sys.exit(child.wait())
