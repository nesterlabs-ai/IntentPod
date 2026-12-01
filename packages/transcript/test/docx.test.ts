import { execFileSync } from 'node:child_process'
import { describe,expect,it } from 'vitest'
import { textFromDocx } from '../src/docx.js'

function archive(xml:string,name='word/document.xml'):Buffer{return execFileSync('python3',['-c',`import io,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,'w',zipfile.ZIP_DEFLATED) as z: z.writestr(sys.argv[1],sys.argv[2])\nsys.stdout.buffer.write(b.getvalue())`,name,xml])}
describe('real Word archive extraction',()=>{
  it('reads compressed document XML with Unicode and paragraph boundaries',()=>{
    const xml='<w:document><w:body><w:p><w:r><w:t>Ava: We approved the invoice export.</w:t></w:r></w:p><w:p><w:r><w:t>Ben: नमस्ते &amp; thanks.</w:t></w:r></w:p></w:body></w:document>'
    expect(textFromDocx(archive(xml))).toContain('Ava: We approved the invoice export.\nBen: नमस्ते & thanks.')
  })
  it('refuses expansion beyond the configured limit, path traversal and external entities',()=>{
    expect(()=>textFromDocx(archive('<w:p>'+('x'.repeat(10000))+'</w:p>'),{maxXmlBytes:100})).toThrow()
    expect(()=>textFromDocx(archive('<w:p>hello</w:p>','../word/document.xml'))).toThrow('unsafe')
    expect(()=>textFromDocx(archive('<!DOCTYPE x [<!ENTITY y SYSTEM "file:///etc/passwd">]><w:p>&y;</w:p>'))).toThrow('external_entities')
  })
  it('refuses truncated archives, missing documents and corrupted payloads',()=>{
    const bytes=archive('<w:p>A useful transcript</w:p>')
    expect(()=>textFromDocx(bytes.subarray(0,bytes.length-1))).toThrow()
    expect(()=>textFromDocx(archive('<p>other</p>','other.xml'))).toThrow('missing_document')
    const corrupt=Buffer.from(bytes);corrupt[corrupt.indexOf(Buffer.from('word/document.xml'))+18]^=1
    expect(()=>textFromDocx(corrupt)).toThrow()
  })
})
