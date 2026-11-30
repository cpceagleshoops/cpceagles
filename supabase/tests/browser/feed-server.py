# Serves the fixture feeds over HTTPS on 127.0.0.1:8443 (the worker only fetches https URLs).
import http.server, ssl, functools, os
work = os.path.join(os.path.dirname(os.path.abspath(__file__)), '.work')
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=os.path.join(work, 'feeds'))
httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 8443), handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(os.path.join(work, 'cert.pem'), os.path.join(work, 'key.pem'))
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
httpd.serve_forever()
