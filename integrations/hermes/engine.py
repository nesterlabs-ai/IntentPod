"""Small fixed-version Docker Engine client used only by the trusted supervisor."""
import http.client
import json
import socket
import time
from urllib.parse import quote

class EngineError(Exception):
    pass

class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost', timeout=15)
        self.path=path
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)

class Engine:
    def __init__(self, socket_path='/var/run/docker.sock'):
        self.socket_path=socket_path
    def call(self, method, path, body=None, allowed=(200,201,204)):
        connection=UnixHTTPConnection(self.socket_path)
        try:
            connection.request(method,'/v1.47'+path,body=None if body is None else json.dumps(body),headers={'Content-Type':'application/json'})
            response=connection.getresponse();data=response.read(4*1024*1024+1)
            if response.status not in allowed or len(data)>4*1024*1024:
                raise EngineError('container operation was not confirmed')
            return json.loads(data) if data else None
        finally:
            connection.close()
    def inspect(self, name):
        return self.call('GET','/containers/'+quote(name,safe='')+'/json')
    def exec(self,name,argv):
        operation=self.call('POST','/containers/'+quote(name,safe='')+'/exec',{'Cmd':argv,'AttachStdout':True,'AttachStderr':True,'Tty':False})['Id']
        connection=UnixHTTPConnection(self.socket_path)
        try:
            connection.request('POST','/v1.47/exec/'+operation+'/start',json.dumps({'Detach':False,'Tty':False}),headers={'Content-Type':'application/json'})
            response=connection.getresponse();data=response.read(2*1024*1024+1)
            if response.status!=200 or len(data)>2*1024*1024:raise EngineError('worker command outcome is unavailable')
        finally:connection.close()
        status=self.call('GET','/exec/'+operation+'/json')
        if status.get('Running') or status.get('ExitCode')!=0:raise EngineError('worker command failed')
        output=bytearray();position=0
        while position<len(data):
            if position+8>len(data):raise EngineError('truncated container stream')
            size=int.from_bytes(data[position+4:position+8],'big');end=position+8+size
            if end>len(data) or data[position] not in (1,2):raise EngineError('invalid container stream')
            if data[position]==1:output.extend(data[position+8:end])
            position=end
        return json.loads(output)

    def logs(self,name):
        connection=UnixHTTPConnection(self.socket_path)
        try:
            connection.request('GET','/v1.47/containers/'+quote(name,safe='')+'/logs?stdout=1&stderr=1')
            response=connection.getresponse();data=response.read(1024*1024+1)
            if response.status!=200 or len(data)>1024*1024:raise EngineError('verification output exceeded its bound')
        finally:connection.close()
        output=bytearray();position=0
        while position<len(data):
            if position+8>len(data):raise EngineError('truncated verification output')
            size=int.from_bytes(data[position+4:position+8],'big');end=position+8+size
            if end>len(data):raise EngineError('truncated verification output')
            if data[position]==1:output.extend(data[position+8:end])
            position=end
        return bytes(output)
