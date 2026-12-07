"use strict";var n=Object.defineProperty;var p=Object.getOwnPropertyDescriptor;var u=Object.getOwnPropertyNames;var h=Object.prototype.hasOwnProperty;var l=(r,e)=>{for(var s in e)n(r,s,{get:e[s],enumerable:!0})},y=(r,e,s,t)=>{if(e&&typeof e=="object"||typeof e=="function")for(let i of u(e))!h.call(r,i)&&i!==s&&n(r,i,{get:()=>e[i],enumerable:!(t=p(e,i))||t.enumerable});return r};var g=r=>y(n({},"__esModule",{value:!0}),r);var E={};l(E,{ethNameService:()=>f});module.exports=g(E);var c=require("./_apRuntimeShim.cjs");var o=require("./_apRuntimeShim.cjs");var d=require("./_apRuntimeShim.cjs"),a={auth:d.PieceAuth.SecretText({displayName:"API Key",description:"*Get your api Key: https://thegraph.com/studio/apikeys",required:!0}),apiCall:async function(r,e,s=void 0,t=void 0){let i={"Content-Type":"application/json"};return t&&(i.Authorization=`Bearer ${t}`),(await fetch(r,{method:e,headers:i,body:s?JSON.stringify(s):void 0})).json()}};var m=(0,o.createAction)({name:"listEnsDomains",auth:a.auth,displayName:"List ENS Domains",description:"List the ENS domains for a given address.",audience:"both",aiMetadata:{description:"Look up all Ethereum Name Service (ENS) domains owned by a given Ethereum address by querying the ENS subgraph on The Graph. Use to discover which ENS names an address controls, along with their subdomains, resolver, and metadata. Requires the wallet address; case is normalized automatically. Read-only and idempotent.",idempotent:!0},props:{address:o.Property.ShortText({displayName:"Address",description:"Address to list ENS domains for",required:!0})},async run(r){let{address:e}=r.propsValue;if(!e)throw new Error("Address is required");let s=`
    {
      domains(where: { owner: "${e.toLowerCase()}" }) {
          id
          name
          labelName
          labelhash
          parent {
            id
          }
          subdomains {
            id
            name
          }
          subdomainCount
          resolvedAddress {
            id
          }
          resolver {
            id
            address
          }
          ttl
          isMigrated
          createdAt
        }
    }
    `,t=await a.apiCall(`https://gateway.thegraph.com/api/${r.auth.secret_text}/subgraphs/id/5XqPmWe6gjyrJtFn9cLy237i4cWw2j9HcUJEXsP5qGtH`,"POST",{query:s});if(t.errors)throw new Error(t.errors[0].message);return t.data.domains}});var f=(0,c.createPiece)({displayName:"Ethereum Name Service (ENS)",description:"Ethereum Name Service (ENS) is a decentralized naming system on the Ethereum blockchain.",auth:a.auth,minimumSupportedRelease:"0.20.0",logoUrl:"https://cdn.activepieces.com/pieces/eth-name-service.png",authors:["reemayoush"],actions:[m],triggers:[]});0&&(module.exports={ethNameService});
