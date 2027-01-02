"""Process-local CONNECT guard for one official Codex turn. No TLS termination.

OpenAI client keeps end-to-end TLS. No certificate setup, credential handling,
HTTP inspection, packet files or system proxy changes. Only chatgpt.com:443.
Once armed there is one fresh connection. After the first outbound encrypted
record we hold ALL downstream bytes. Before delivering any of them we remove
the upstream leg permanently, including any subsequent CONNECT. This stops
response-triggered replay even if the caller tries to recover a 401 internally.
A partial upload or handshake stall fails closed. This is not an HTTP counter.
"""
import socket, threading, select, time, socketserver
from contextlib import closing

def stop(sock):
    try:sock.shutdown(socket.SHUT_RDWR)
    except OSError:pass

def readn(conn,n):
    data=bytearray()
    while len(data)<n:
        chunk=conn.recv(n-len(data))
        if not chunk:raise EOFError
        data.extend(chunk)
    return bytes(data)

def upload(client,server,metrics):
    # No client data before the initial TLS handshake. Reject 0-RTT.
    encrypt=False
    records=0
    remoteHello=False
    while not encrypt:
        ready=select.select([client,server],[],[],8)[0]
        if not ready:raise TimeoutError
        if client in ready:
            hdr=readn(client,5)
            kind=hdr[0]
            length=int.from_bytes(hdr[3:5],'big')
            if hdr[1]!=3 or kind not in (20,22,23) or not 0<length<=18432:raise ValueError
            if not records and kind!=22:raise ValueError
            if kind==23 and not remoteHello:raise ValueError
            if records>12:raise ValueError
            records+=1
            server.sendall(hdr+readn(client,length))
            encrypt=kind==23
        if server in ready and not encrypt:
            buf=server.recv(65536)
            if not buf:raise EOFError
            client.sendall(buf)
            remoteHello=True
    # No data from the remote is released at all in this phase. Wait a short
    # interval to allow split writes of the same message. No server response
    # can trigger an additional upload while the first one is being collected.
    deadline=time.monotonic()+2
    budget=65536
    while select.select([client],[],[],.4)[0]:
        if time.monotonic()>deadline:raise TimeoutError
        buf=client.recv(65536)
        if not buf:raise EOFError
        budget-=len(buf)
        if budget<0:raise ValueError
        server.sendall(buf)
    metrics['largeFlight']=(65536-budget+length)>768
    metrics['uploadClosedBeforeDelivery']=True

def deliver(client,server,metrics):
    # No server.send or client.recv here, by design. A TCP half-close could
    # cancel the original HTTP exchange, so close the forwarding leg instead.
    while True:
        buf=server.recv(65536)
        if not buf:return
        client.sendall(buf)
        metrics['downstream']=True

def preflight(client,server):
    while True:
        ready=select.select([client,server],[],[],.1)[0]
        if not ready:
            if client.fileno()<0:break
            continue
        for src in ready:
            buf=src.recv(65536)
            if not buf:return
            (server if src is client else client).sendall(buf)

class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        client=self.request
        client.settimeout(8)
        g=self.server
        try:
            # A normal unauthenticated HTTP CONNECT preamble only.
            h=bytearray()
            while not h.endswith(b'\r\n\r\n'):
                if len(h)>=2048:raise ValueError
                h+=readn(client,1)
            if h.split(b'\r\n',1)[0]!=g.allowed:
                with g.lock:g.stats['hostRejected']+=1
                return
            del h
            with g.lock:
                phase=g.phase
                if phase=='preflight':
                    g.shared.add(client)
                    g.stats['preflightConnections']+=1
                elif phase=='armed':
                    g.phase='spent'
                    g.stats['singleConnections']+=1
                else:
                    g.stats['extraDenied']+=1
                    return
            with closing(g.connect()) as server:
                server.settimeout(30)
                client.sendall(b'HTTP/1.1 200 Connection Established\r\n\r\n')
                if phase=='preflight':preflight(client,server)
                else:
                    upload(client,server,g.stats)
                    deliver(client,server,g.stats)
        except (OSError,EOFError,ValueError):pass
        finally:
            with g.lock:g.shared.discard(client)

class OneWay(socketserver.ThreadingTCPServer):
    allowed=b'CONNECT chatgpt.com:443 HTTP/1.1'
    daemon_threads=True
    def __init__(self):
        super().__init__(('127.0.0.1',0),Relay)
        self.lock=threading.Lock()
        self.shared=set()
        self.phase='preflight'
        self.stats=dict(preflightConnections=0,singleConnections=0,hostRejected=0,
                        extraDenied=0,uploadClosedBeforeDelivery=False,downstream=False)
    def connect(self):
        return socket.create_connection(('chatgpt.com',443),timeout=8)
    def env(self):
        endpoint='http://127.0.0.1:'+str(self.server_address[1])
        return dict(HTTPS_PROXY=endpoint,HTTP_PROXY=endpoint,ALL_PROXY=endpoint,NO_PROXY='')
    def __enter__(self):
        self.worker=threading.Thread(target=self.serve_forever,daemon=True)
        self.worker.start()
        return self
    def arm(self,read_only_probe=False):
        with self.lock:
            if self.phase!='preflight' or (not read_only_probe and not self.stats['preflightConnections']):
                raise RuntimeError('not_verified')
            self.phase='sealed'
            for client in self.shared:
                stop(client)
                client.close()
        # Let HTTP clients discard precheck sockets. No traffic during this
        # interval can open a session, including a background connection.
        time.sleep(.45)
        with self.lock:
            if self.shared or self.stats['extraDenied']:
                raise RuntimeError('busy')
            self.phase='armed'
    def __exit__(self,*args):
        with self.lock:
            self.phase='closed'
            for client in self.shared:stop(client)
        self.shutdown()
        self.server_close()
        self.worker.join(2)
