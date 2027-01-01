#!/usr/bin/env python3
"""Private fixed SSH forced-command client; do not install until review."""
import os, socket, stat, sys, signal
SOCKET="/run/aru-sit-seed/broker.sock"
MAX=4096
def fail():
    sys.stdout.write('{"ok":false}\n')
    return 1
def main():
    signal.alarm(115)
    if os.environ.get("SSH_ORIGINAL_COMMAND") or os.getuid()==0:return fail()
    try:
        st=os.lstat(SOCKET)
        if not stat.S_ISSOCK(st.st_mode) or st.st_uid!=os.getuid() or stat.S_IMODE(st.st_mode)!=0o600:return fail()
        raw=sys.stdin.buffer.readline(MAX+1)
        if len(raw)>MAX or not raw.endswith(b"\n") or sys.stdin.buffer.read(1):return fail()
        with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as sock:
            sock.settimeout(110);sock.connect(SOCKET);sock.sendall(raw);sock.shutdown(socket.SHUT_WR)
            result=b""
            while True:
                chunk=sock.recv(2048)
                if not chunk:break
                result+=chunk
                if len(result)>MAX:return fail()
        if not result.endswith(b"\n"):return fail()
        sys.stdout.buffer.write(result);return 0
    except (OSError,ValueError):return fail()
if __name__=="__main__":raise SystemExit(main())
