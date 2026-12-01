import type { CommunicationAdapter, CommunicationMessage, CommunicationReceipt } from '@nester/delivery'

export class MemberPortalCommunicationAdapter implements CommunicationAdapter {
  private readonly endpoint: string
  constructor(private readonly config: {baseUrl:string;token:string}, private readonly fetchClient:typeof fetch=fetch) {
    const base=new URL(config.baseUrl)
    if(!['http:','https:'].includes(base.protocol)||base.username||base.password||base.search||base.hash||config.token.length<24)throw new Error('Invalid member portal communication configuration')
    this.endpoint=`${base.toString().replace(/\/+$/,'')}/api/operator/delivery/messages`
  }
  async send(message:CommunicationMessage):Promise<CommunicationReceipt>{
    const response=await this.fetchClient(this.endpoint,{method:'POST',redirect:'error',headers:{authorization:`Bearer ${this.config.token}`,'content-type':'application/json'},body:JSON.stringify(message),signal:AbortSignal.timeout(15_000)})
    if(!response.ok)throw new Error(`Member portal did not accept the delivery event (${response.status})`)
    const text=await response.text()
    if(Buffer.byteLength(text)>16_384)throw new Error('Member portal receipt exceeds its bound')
    let result:unknown;try{result=JSON.parse(text)}catch{throw new Error('Member portal returned an invalid receipt')}
    if(!result||typeof result!=='object')throw new Error('Member portal returned an invalid receipt')
    const receipt=result as CommunicationReceipt
    if(receipt.id!==message.id||receipt.channelId!==message.channelId||typeof receipt.externalMessageId!=='string'||!receipt.externalMessageId||receipt.externalMessageId.length>500)throw new Error('Member portal receipt does not match the delivery event')
    return {id:receipt.id,channelId:receipt.channelId,externalMessageId:receipt.externalMessageId}
  }
}
