"use strict";var h=Object.defineProperty;var f=Object.getOwnPropertyDescriptor;var A=Object.getOwnPropertyNames;var S=Object.prototype.hasOwnProperty;var I=(r,e)=>{for(var o in e)h(r,o,{get:e[o],enumerable:!0})},O=(r,e,o,a)=>{if(e&&typeof e=="object"||typeof e=="function")for(let t of A(e))!S.call(r,t)&&t!==o&&h(r,t,{get:()=>e[t],enumerable:!(a=f(e,t))||a.enumerable});return r};var b=r=>O(h({},"__esModule",{value:!0}),r);var R={};I(R,{saleor:()=>T,saleorAuth:()=>n});module.exports=b(R);var i=require("./_apRuntimeShim.cjs");var u=require("./_apRuntimeShim.cjs");var s=require("./_apRuntimeShim.cjs"),g=(0,u.createAction)({name:"rawGraphqlQuery",displayName:"Raw GraphQL query",description:"Perform a raw GraphQL query",audience:"both",aiMetadata:{description:"Sends an arbitrary GraphQL operation (query or mutation) to the Saleor GraphQL endpoint with optional variables. Use this as the escape hatch when no dedicated action covers the data or operation you need. Not idempotent in general: it can run mutations, so repeating it may create or change data depending on the operation you supply.",idempotent:!1},auth:n,props:{query:u.Property.LongText({displayName:"Query",required:!0}),variables:u.Property.Object({displayName:"Parameters",required:!1})},async run({auth:r,propsValue:e}){let{query:o,variables:a}=e,{token:t,apiUrl:m}=r.props;return await s.httpClient.sendRequest({url:m,method:s.HttpMethod.POST,body:JSON.stringify({query:o,variables:a}),authentication:{type:s.AuthenticationType.BEARER_TOKEN,token:t}})}});var l=require("./_apRuntimeShim.cjs");var d=require("./_apRuntimeShim.cjs"),q=(0,l.createAction)({name:"getOrder",displayName:"Get an order",description:"Get an order according to the ID",audience:"both",aiMetadata:{description:"Fetches a single Saleor order by its order ID, returning core fields such as number, status, total, customer, and line items. Use it to look up the current details of a known order. Requires the order ID and is read-only and idempotent.",idempotent:!0},auth:n,props:{orderId:l.Property.ShortText({displayName:"The ID of the order",required:!0})},async run({auth:r,propsValue:e}){let o=e.orderId,{token:a,apiUrl:t}=r.props;return await d.httpClient.sendRequest({url:t,method:d.HttpMethod.POST,body:JSON.stringify({query:`
            query GetOrder($orderId: ID!) {
                order(id: $orderId) {
                    id
                    number
                    created
                    status
                    
                    total {
                        gross {
                            amount
                            currency
                        }
                    }
                    
                    user {
                        email
                        firstName
                        lastName
                    }
                    
                    lines {
                        productName
                        variantName
                        quantity
                        unitPrice {
                            gross {
                                amount
                                currency
                            }
                        }
                    }
                }
            }
        `,variables:{orderId:o}}),authentication:{type:d.AuthenticationType.BEARER_TOKEN,token:a}})}});var c=require("./_apRuntimeShim.cjs");var p=require("./_apRuntimeShim.cjs"),N=(0,c.createAction)({name:"addOrderNote",displayName:"Add Order Note",description:"Add a note to a Saleor order",audience:"both",aiMetadata:{description:"Adds a note to a Saleor order identified by its order ID, appending the given message to that order. Use it to record a comment or annotation on a known order. Requires the order ID and message; not idempotent, since each call appends another note.",idempotent:!1},auth:n,props:{orderId:c.Property.ShortText({displayName:"Order ID",description:"The ID of the order",required:!0}),message:c.Property.LongText({displayName:"Note Message",description:"The content of the note",required:!0})},async run({auth:r,propsValue:e}){let{orderId:o,message:a}=e,{token:t,apiUrl:m}=r.props;return await p.httpClient.sendRequest({url:m,method:p.HttpMethod.POST,body:JSON.stringify({query:`
        mutation AddOrderNote($orderId: ID!, $message: String!) {
            orderNoteAdd(
                order: $orderId,
                input: {
                    message: $message,
                }
            ) {
                order {
                    id
                    number
                }
            }
        }
    `,variables:{orderId:o,message:a}}),authentication:{type:p.AuthenticationType.BEARER_TOKEN,token:t}})}});var n=i.PieceAuth.CustomAuth({description:"Saleor",required:!0,props:{apiUrl:i.Property.ShortText({displayName:"Saleor API URL",required:!0,description:"Your Saleor GraphQL API endpoint"}),token:i.Property.ShortText({displayName:"Saleor token",required:!0,description:"Your token"})}}),T=(0,i.createPiece)({displayName:"Saleor",auth:n,minimumSupportedRelease:"0.36.1",logoUrl:"https://cdn.activepieces.com/pieces/saleor.png",authors:["Kevinyu-alan"],actions:[g,q,N],triggers:[]});0&&(module.exports={saleor,saleorAuth});
