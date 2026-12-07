"use strict";var s=Object.defineProperty;var v=Object.getOwnPropertyDescriptor;var y=Object.getOwnPropertyNames;var f=Object.prototype.hasOwnProperty;var A=(o,e)=>{for(var i in e)s(o,i,{get:e[i],enumerable:!0})},I=(o,e,i,p)=>{if(e&&typeof e=="object"||typeof e=="function")for(let n of y(e))!f.call(o,n)&&n!==i&&s(o,n,{get:()=>e[n],enumerable:!(p=v(e,n))||p.enumerable});return o};var k=o=>I(s({},"__esModule",{value:!0}),o);var D={};A(D,{moveoAi:()=>x});module.exports=k(D);var u=require("./_apRuntimeShim.cjs"),m=require("./_apRuntimeShim.cjs");var r=require("./_apRuntimeShim.cjs");var c=require("./_apRuntimeShim.cjs"),t=c.PieceAuth.SecretText({displayName:"API Key",description:"Generate an API key in Deploy \u2192 Developer Tools \u2192 API Keys.",required:!0});var l=(0,r.createTrigger)({name:"dialog_expired",displayName:"Dialog Expired",description:"Triggers when the dialog expires.",aiMetadata:{description:"Fires when a Moveo conversation (dialog) expires due to inactivity or reaching its session timeout. The event payload represents the expired dialog, including its identifiers and session context, signaling that the conversation has ended without explicit closure."},auth:t,props:{setupInstructions:r.Property.MarkDown({value:`
**Quick Setup:**

1. In Moveo: **Deploy \u2192 Developer Tools \u2192 Event notifications**
2. Click **Create event**
3. Select the event **Dialog expired**
4. **URL:** \`{{webhookUrl}}\`
5. (Optional) Set a **Secret** and keep it saved for webhook verification
6. Click **Create**
      `})},sampleData:null,type:r.TriggerStrategy.WEBHOOK,async onEnable(){},async onDisable(){},async run(o){let e=o.payload.body;return[typeof e=="string"?JSON.parse(e):e]}});var a=require("./_apRuntimeShim.cjs");var d=(0,a.createTrigger)({name:"dialog_insights",displayName:"Dialog Insights",description:"Triggers when the dialog insights are available.",aiMetadata:{description:"Fires when Moveo finishes computing analytics and insights for a completed conversation (dialog). The event payload represents the dialog insights, such as summary, sentiment, resolution, and other derived metrics for that conversation."},auth:t,props:{setupInstructions:a.Property.MarkDown({value:`
**Quick Setup:**

1. In Moveo: **Deploy \u2192 Developer Tools \u2192 Event notifications**
2. Click **Create event**
3. Select the event **Dialog insights**
4. **URL:** \`{{webhookUrl}}\`
5. (Optional) Set a **Secret** and keep it saved for webhook verification
6. Click **Create**
      `})},sampleData:null,type:a.TriggerStrategy.WEBHOOK,async onEnable(){},async onDisable(){},async run(o){let e=o.payload.body;return[typeof e=="string"?JSON.parse(e):e]}});var g=[l,d];var h=require("./_apRuntimeShim.cjs");var x=(0,u.createPiece)({displayName:"Moveo",description:"Moveo.AI is a conversational AI platform that powers the toughest conversations through GenAI agents, driving efficiency and financial outcomes.",auth:t,minimumSupportedRelease:"0.36.1",logoUrl:"https://cdn.activepieces.com/pieces/moveo-ai.png",categories:[m.PieceCategory.ARTIFICIAL_INTELLIGENCE],authors:["onyedikachi-david"],actions:[(0,h.createCustomApiCallAction)({auth:t,baseUrl:()=>"https://api.moveo.ai/api/v1",authMapping:async o=>({Authorization:`apikey ${o.secret_text}`}),props:{queryParams:{description:"Most Moveo endpoints require account_slug as a query parameter.",defaultValue:{account_slug:""}}}})],triggers:g});0&&(module.exports={moveoAi});
