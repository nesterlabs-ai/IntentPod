"""Assignment-scoped model/system access; workers never receive upstream secrets."""
import hmac
import json
import os
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from urllib.parse import unquote,urlsplit
from urllib.request import Request,build_opener,HTTPRedirectHandler
from urllib.error import HTTPError

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*_args):return None

def resolve_route(config,method,path):
    parsed=urlsplit(path)
    decoded=parsed.path
    for _ in range(4):
        clean=unquote(decoded)
        if clean==decoded:break
        decoded=clean
    if any(part in ('.','..') for part in decoded.split('/')) or '\\' in decoded:raise ValueError('encoded path escape')
    if parsed.scheme or parsed.netloc or parsed.fragment or '\\' in path or any(part in ('.','..') for part in unquote(parsed.path).split('/')):raise ValueError('invalid route')
    if parsed.path=='/v1/chat/completions' and method=='POST':
        return config['modelUrl'].rstrip('/')+'/chat/completions',{'Authorization':'Bearer '+config['modelToken']}
    parts=parsed.path.split('/',3)
    if len(parts)!=4 or parts[1]!='systems' or parts[2] not in config.get('systems',{}):raise ValueError('system is not approved')
    system=config['systems'][parts[2]]
    if method not in system['methods'] or (method not in ('GET','HEAD','OPTIONS') and 'write' not in config['actions']):raise ValueError('method is not approved')
    relative='/'+parts[3]
    if not any(relative==prefix.rstrip('/') or relative.startswith(prefix.rstrip('/')+'/') for prefix in system.get('paths',['/'])):raise ValueError('path is not approved')
    return system['baseUrl'].rstrip('/')+relative+('?' + parsed.query if parsed.query else ''),dict(system.get('headers',{}))

def server(config,host='0.0.0.0',port=8080):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_args):pass
        def handle_request(self):
            try:
                if not hmac.compare_digest(self.headers.get('Authorization',''),'Bearer '+config['workerToken']):raise ValueError('unauthorized')
                url,headers=resolve_route(config,self.command,self.path)
                size=int(self.headers.get('Content-Length','0'))
                if not 0<=size<=1024*1024:raise ValueError('request too large')
                headers['Content-Type']='application/json'
                request=Request(url,data=self.rfile.read(size) if size else None,method=self.command,headers=headers)
                try:response=build_opener(NoRedirect).open(request,timeout=300)
                except HTTPError as error:response=error
                with response:
                    data=response.read(8*1024*1024+1)
                    if len(data)>8*1024*1024:raise ValueError('response too large')
                    self.send_response(response.status);self.send_header('Content-Type',response.headers.get('Content-Type','application/json'));self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
            except Exception:
                self.send_response(403);self.send_header('Content-Type','application/json');self.end_headers();self.wfile.write(b'{"error":"assignment_egress_denied_or_unavailable"}')
        do_GET=handle_request;do_POST=handle_request;do_PUT=handle_request;do_PATCH=handle_request;do_DELETE=handle_request;do_HEAD=handle_request;do_OPTIONS=handle_request
    return ThreadingHTTPServer((host,port),Handler)

if __name__=='__main__':server(json.loads(os.environ['NESTERAI_EGRESS_CONFIG'])).serve_forever()
