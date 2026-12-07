"use strict";var p=Object.defineProperty;var g=Object.getOwnPropertyDescriptor;var I=Object.getOwnPropertyNames;var A=Object.prototype.hasOwnProperty;var v=(e,t)=>{for(var o in t)p(e,o,{get:t[o],enumerable:!0})},x=(e,t,o,n)=>{if(t&&typeof t=="object"||typeof t=="function")for(let r of I(t))!A.call(e,r)&&r!==o&&p(e,r,{get:()=>t[r],enumerable:!(n=g(t,r))||n.enumerable});return e};var C=e=>x(p({},"__esModule",{value:!0}),e);var H={};v(H,{hystruct:()=>T});module.exports=C(H);var f=require("./_apRuntimeShim.cjs"),k=require("./_apRuntimeShim.cjs");var i=require("./_apRuntimeShim.cjs"),m=require("./_apRuntimeShim.cjs");var u=require("./_apRuntimeShim.cjs"),a=u.PieceAuth.SecretText({displayName:"API Key",description:`
To get your API key:
1. Log in to your Hystruct dashboard
2. Click on your profile picture (top right)
3. Click **Settings**
4. Click **API Keys**
5. Copy and paste your API key here
`,required:!0});var l=require("./_apRuntimeShim.cjs"),P="https://api.hystruct.com";async function y({apiKey:e,method:t,endpoint:o,query:n,body:r}){let d={};if(n)for(let[b,c]of Object.entries(n))c!=null&&(d[b]=String(c));return(await l.httpClient.sendRequest({method:t,url:`${P}${o}`,headers:{"x-api-key":e,"Content-Type":"application/json"},queryParams:d,body:r})).body}var h=(0,i.createAction)({auth:a,name:"create_job",displayName:"Create Job",description:"Create and queue a new job to run for a workflow",audience:"both",aiMetadata:{description:"Queues a new job to execute a Hystruct document-structuring/data-extraction workflow, identified by its workflow ID. Use this to kick off a workflow run on demand. Not idempotent: each call enqueues a separate job run.",idempotent:!1},props:{workflowId:i.Property.ShortText({displayName:"Workflow ID",description:"The ID of the workflow to run",required:!0})},async run(e){let{workflowId:t}=e.propsValue;return await y({apiKey:e.auth.secret_text,method:m.HttpMethod.POST,endpoint:`/v1/workflows/${t}/queue`})}});var s=require("./_apRuntimeShim.cjs");var w=(0,s.createTrigger)({auth:a,name:"workflow_event",displayName:"Workflow Event",description:"Triggers when a workflow event occurs (e.g., job completed, data updated)",aiMetadata:{description:"Fires when Hystruct sends a workflow event to the registered webhook, such as a job completing or extracted data being updated; the specific event types are configured in the Hystruct dashboard and can be filtered to a single workflow ID."},type:s.TriggerStrategy.WEBHOOK,props:{markdown:s.Property.MarkDown({value:`## Webhook Setup

To receive workflow events, set up a webhook in your Hystruct dashboard:

1. Log in to Hystruct and go to **Integrations**
2. Click **Webhooks** \u2192 **Create webhook**
3. Paste this URL as the Webhook URL:
\`\`\`text
{{webhookUrl}}
\`\`\`
4. Select the events you want to subscribe to
5. Optionally enter a Workflow ID to filter events
6. Click **Save**
`})},async onEnable(){},async onDisable(){},async run(e){return[e.payload.body]},async test(){return[{workflowId:"wf_abc123",event:"job.completed",data:{jobId:"job_xyz789",status:"completed",completedAt:new Date().toISOString()}}]},sampleData:{workflowId:"wf_abc123",event:"job.completed",data:{jobId:"job_xyz789",status:"completed",completedAt:"2024-01-15T10:30:00Z"}}});var T=(0,f.createPiece)({displayName:"Hystruct",description:"AI-powered document structuring and data extraction",auth:a,minimumSupportedRelease:"0.36.1",logoUrl:"https://cdn.activepieces.com/pieces/hystruct.png",categories:[k.PieceCategory.ARTIFICIAL_INTELLIGENCE],authors:["onyedikachi-david"],actions:[h],triggers:[w]});0&&(module.exports={hystruct});
