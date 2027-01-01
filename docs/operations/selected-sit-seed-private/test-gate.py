#!/usr/bin/env python3
"""Disposable gate tests, no installed service or real credential."""
import os, pathlib, socket, subprocess, tempfile, threading, unittest, sys
SOURCE=pathlib.Path(__file__).with_name("aru-sit-seed-gate.py")
class GateFixture(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.sockpath=str(pathlib.Path(self.temp.name)/"fixture.sock")
        self.gate=pathlib.Path(self.temp.name)/"gate.py"
        self.gate.write_text(SOURCE.read_text().replace("/run/aru-sit-seed/broker.sock",self.sockpath))
    def tearDown(self):self.temp.cleanup()
    def call(self,body=b"{}\n",command=""):
        env={**os.environ,"SSH_ORIGINAL_COMMAND":command}
        return subprocess.run([sys.executable,str(self.gate)],input=body,env=env,capture_output=True,timeout=5)
    def test_arbitrary_command_denied(self):
        r=self.call(command="bash");self.assertNotEqual(r.returncode,0);self.assertEqual(r.stdout,b'{"ok":false}\n')
    def test_wrong_socket_owner_mode_and_oversize_denied(self):
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(self.sockpath);os.chmod(self.sockpath,0o666)
            self.assertNotEqual(self.call().returncode,0)
            os.chmod(self.sockpath,0o600)
            self.assertNotEqual(self.call(b"x"*4097+b"\n").returncode,0)
            self.assertNotEqual(self.call(b"{}\n{}\n").returncode,0)
    @unittest.skipIf(os.getuid()==0,"fixture requires ordinary unprivileged UID")
    def test_single_bounded_frame_only(self):
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(self.sockpath);os.chmod(self.sockpath,0o600);server.listen(1);server.settimeout(3)
            received=[]
            def serve():
                client,_=server.accept()
                with client:
                    raw=b""
                    while True:
                        part=client.recv(1024)
                        if not part:break
                        raw+=part
                    received.append(raw);client.sendall(b'{"ok":false}\n')
            t=threading.Thread(target=serve);t.start()
            r=self.call(b'{"fixture":true}\n');t.join(4)
            self.assertEqual(received,[b'{"fixture":true}\n']);self.assertEqual(r.stdout,b'{"ok":false}\n');self.assertEqual(r.returncode,0)
if __name__=="__main__":unittest.main()
