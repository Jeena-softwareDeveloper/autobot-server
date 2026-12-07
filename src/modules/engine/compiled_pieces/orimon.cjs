"use strict";var c=Object.defineProperty;var f=Object.getOwnPropertyDescriptor;var b=Object.getOwnPropertyNames;var w=Object.prototype.hasOwnProperty;var k=(e,t)=>{for(var a in t)c(e,a,{get:t[a],enumerable:!0})},v=(e,t,a,s)=>{if(t&&typeof t=="object"||typeof t=="function")for(let o of b(t))!w.call(e,o)&&o!==a&&c(e,o,{get:()=>t[o],enumerable:!(s=f(t,o))||s.enumerable});return e};var I=e=>v(c({},"__esModule",{value:!0}),e);var x={};k(x,{orimon:()=>S});module.exports=I(x);var u=require("./_apRuntimeShim.cjs");var d=require("./_apRuntimeShim.cjs"),n=d.PieceAuth.SecretText({displayName:"Orimon API Key",description:`
To get your Orimon API Key:

1. **Login to your Orimon Dashboard**
2. **Click the profile icon** (image icon) in the Top Right corner
3. **Select "Profile"** from the menu
4. **Click "Generate Your Secret Key"** to create a new API key
5. **Click the eye icon** to reveal your key
6. **Copy the key** and paste it here

For more details, visit: [Orimon Developer API Docs](https://orimon.gitbook.io/docs/developer-api/getting-started-with-apis)
  `,required:!0});var r=require("./_apRuntimeShim.cjs");var p=require("./_apRuntimeShim.cjs"),h=(0,r.createAction)({auth:n,name:"sendMessage",displayName:"Send Message",description:"Send a message to an Orimon chatbot and get a response",audience:"both",aiMetadata:{description:"Send a text message to an Orimon chatbot for a given tenant and return the bot's reply. Use to drive a conversational exchange with the chatbot. Requires the tenant ID (from the bot configuration page URL); each call posts a new message and generates a fresh conversation session, so it is not idempotent.",idempotent:!1},props:{tenantId:r.Property.ShortText({displayName:"Tenant ID",description:'To get it: Login to your dashboard and click on the bot configuration page. At the top in the URL bar, copy the value starting after "tenant/" to the end.',required:!0}),messageText:r.Property.LongText({displayName:"Message",description:"The message to send to the chatbot",required:!0}),messageId:r.Property.ShortText({displayName:"Message ID",description:"Unique identifier for this message",required:!1})},async run(e){let{tenantId:t,messageText:a,messageId:s}=e.propsValue,o=e.auth,y={type:"message",info:{psid:`${Math.random().toString(36).substring(2,15)}_${t}`,sender:"user",tenantId:t,platformName:"web"},message:{id:s||`msg_${Date.now()}`,type:"text",payload:{text:a}}};try{return(await p.httpClient.sendRequest({method:p.HttpMethod.POST,url:"https://channel-connector.orimon.ai/orimon/v1/conversation/api/message",headers:{authorization:`apiKey ${o}`,"Content-Type":"application/json"},body:y})).body}catch(m){throw new Error(`Failed to send message to Orimon: ${m instanceof Error?m.message:"Unknown error"}`)}}});var i=require("./_apRuntimeShim.cjs");var l=(0,i.createTrigger)({auth:n,name:"newLead",displayName:"New Lead",description:"Trigger when a new lead is captured by your Orimon chatbot",aiMetadata:{description:"Fires when the Orimon chatbot captures a new lead, delivering the lead details (such as contact email, IP/geolocation, and browser/platform info) via a configured webhook."},props:{markdown:i.Property.MarkDown({value:`
## Webhook Configuration for Orimon

To enable this trigger, follow these steps to configure the webhook in your Orimon account:

### Step-by-Step Setup:

1. **Login to Orimon Dashboard** - [https://orimon.ai/login](https://orimon.ai/login).
2. **Go to Bot Overview**.
3. **Navigate to LeadFlow Integrations** - On the overview page, click on the **Settings** tab, then select **LeadFlow Integrations**
4. **Select Webhook** - Click on the "Webhook" option from the integrations page
5. **Paste the Webhook URL** - In the "Webhook URL" input field, paste the following URL:
\`\`\`text
{{webhookUrl}}
\`\`\`
6. **Submit** - Click the "Submit" button to save the configuration    `})},sampleData:{email:"test@test.com",host:"channel-connector.orimon.ai",origin:"https://bot.orimon.ai",referer:"https://bot.orimon.ai/deploy/index.html?tenantId=tenantId&testBot=true&defaultOpen=true",clientIp:"111.11.1.111",userIp:"111.11.1.111",userIpCity:"Mumbai",userIpCountry:"IN",platform_info:{description:"Chrome 142.0.0.0 on Windows 10 64-bit",layout:"Blink",manufacturer:null,name:"Chrome",prerelease:null,product:null,ua:"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",version:"142.0.0.0",os:{architecture:64,family:"Windows",version:"10"},device:"Desktop",device_name:"NA"}},type:i.TriggerStrategy.WEBHOOK,async onEnable(e){},async onDisable(e){},async run(e){return[e.payload.body]}});var g=require("./_apRuntimeShim.cjs"),S=(0,u.createPiece)({displayName:"Orimon",auth:n,minimumSupportedRelease:"0.36.1",logoUrl:"https://cdn.activepieces.com/pieces/orimon.png",authors:["sanket-a11y"],actions:[h,(0,g.createCustomApiCallAction)({auth:n,baseUrl:()=>"https://channel-connector.orimon.ai/orimon/v1",authMapping:async e=>({authorization:`apiKey ${e.secret_text}`})})],triggers:[l]});0&&(module.exports={orimon});
