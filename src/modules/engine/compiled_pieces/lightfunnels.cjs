"use strict";var S=Object.defineProperty;var B=Object.getOwnPropertyDescriptor;var K=Object.getOwnPropertyNames;var j=Object.prototype.hasOwnProperty;var H=(e,t)=>{for(var r in t)S(e,r,{get:t[r],enumerable:!0})},Y=(e,t,r,i)=>{if(t&&typeof t=="object"||typeof t=="function")for(let s of K(t))!j.call(e,s)&&s!==r&&S(e,s,{get:()=>t[s],enumerable:!(i=B(t,s))||i.enumerable});return e};var Z=e=>Y(S({},"__esModule",{value:!0}),e);var ee={};H(ee,{lightfunnels:()=>X});module.exports=Z(ee);var E=require("./_apRuntimeShim.cjs"),D=require("./_apRuntimeShim.cjs");var P=require("./_apRuntimeShim.cjs"),A=require("./_apRuntimeShim.cjs"),a=P.PieceAuth.OAuth2({grantType:A.OAuth2GrantType.AUTHORIZATION_CODE,authUrl:"https://app.lightfunnels.com/admin/oauth",tokenUrl:"https://services.lightfunnels.com/oauth/access",required:!0,scope:["products,orders,customers,funnels"]});var b=require("./_apRuntimeShim.cjs");var g=require("./_apRuntimeShim.cjs"),o={baseUrl:"https://services.lightfunnels.com/api/v2",async makeGraphQLRequest(e,t,r){let i=await g.httpClient.sendRequest({method:g.HttpMethod.POST,url:this.baseUrl,headers:{Authorization:`Bearer ${e.access_token}`,"Content-Type":"application/json"},body:{query:t,variables:r}});if(i.body.errors)throw new Error(JSON.stringify(i.body.errors));return i.body}};var $=(0,b.createTrigger)({auth:a,name:"new_order",displayName:"New Order",description:"Triggers when a new order is created",aiMetadata:{description:"Fires when an order is confirmed in Lightfunnels (the order/confirmed webhook event), emitting the new order record. Use to react to incoming sales such as fulfillment, notifications, or downstream sync."},props:{},type:b.TriggerStrategy.WEBHOOK,async onEnable(e){let t=`
      mutation CreateWebhookMutation($node: WebhookInput!) {
        createWebhook(node: $node) {
          id
          type
          settings
          url
        }
      }
    `,r={node:{type:"order/confirmed",url:e.webhookUrl,settings:{}}},i=await o.makeGraphQLRequest(e.auth,t,r);await e.store.put("webhook_id",i.data.createWebhook.id)},async onDisable(e){let t=await e.store.get("webhook_id");t&&(await o.makeGraphQLRequest(e.auth,`
        mutation webhooksDeleteMutation($id: ID!) {
          deleteWebhook(id: $id)
        }
      `,{id:t}),await e.store.delete("webhook_id"))},sampleData:{node:{id:"order_123",__typename:"Order",_id:123,total:100,account_id:"acc_123",subtotal:90,discount_value:10,normal_discount_value:10,bundle_discount_value:0,pm_discount_value:0,pm_extra_fees:0,name:"#1001",notes:"",email:"customer@example.com",phone:"+1234567890",archived_at:null,refunded_amount:0,paid_by_customer:100,net_payment:100,original_total:100,refundable:100,created_at:"2023-01-01T00:00:00Z",cancelled_at:null,test:!1,tags:[],shipping:10,shipping_discount:0,funnel_id:"funnel_123",store_id:null,customer:{id:"cust_123",full_name:"John Doe",avatar:"",location:""},custom:{},items:[],payments:[],shipping_address:{first_name:"John",last_name:"Doe",email:"john@example.com",phone:"+1234567890",line1:"123 Main St",line2:"",country:"US",city:"New York",area:"",zip:"10001",state:"NY"},billing_address:{first_name:"John",last_name:"Doe",email:"john@example.com",phone:"+1234567890",line1:"123 Main St",line2:"",country:"US",city:"New York",area:"",zip:"10001",state:"NY"},client_details:{ip:"127.0.0.1"},utm:null,currency:"USD"}},async run(e){return[e.payload.body.node]}});var q=require("./_apRuntimeShim.cjs");var x=(0,q.createTrigger)({auth:a,name:"new_lead",displayName:"New Lead",description:"Triggers when a new lead subscribes",aiMetadata:{description:"Fires when a new lead signs up in Lightfunnels (the contact/signup webhook event), emitting the new customer/contact record. Use to react to newly captured leads such as CRM sync, welcome emails, or list enrollment."},props:{},type:q.TriggerStrategy.WEBHOOK,sampleData:{node:{id:"cus_dummy_id",__typename:"Customer",email:"dummy@example.com",first_name:"John",last_name:"Doe",full_name:"John Doe",phone:"+1 00000-00000",location:"US",avatar:"//www.gravatar.com/avatar/00000000000000000000000000000000",notes:"Sample customer notes",accepts_marketing:!1,custom:{},tags:[],shipping_address:{first_name:"John",last_name:"Doe",email:"dummy@example.com",phone:"+1 00000-00000",line1:"123 Dummy Street",line2:"",country:"US",city:"Sample City",area:"",zip:"000000",state:"CA"},billing_address:{first_name:"John",last_name:"Doe",email:"dummy@example.com",phone:"+1 00000-00000",line1:"123 Dummy Street",line2:"",country:"US",city:"Sample City",area:"",zip:"000000",state:"CA"},leads:[]}},async onEnable(e){let t=`
      mutation CreateWebhookMutation($node: WebhookInput!) {
        createWebhook(node: $node) {
          id
          type
          settings
          url
        }
      }
    `,r={node:{type:"contact/signup",url:e.webhookUrl,settings:{}}},i=await o.makeGraphQLRequest(e.auth,t,r);await e.store.put("webhook_id",i.data.createWebhook.id)},async onDisable(e){let t=await e.store.get("webhook_id");t&&(await o.makeGraphQLRequest(e.auth,`
        mutation webhooksDeleteMutation($id: ID!) {
          deleteWebhook(id: $id)
        }
      `,{id:t}),await e.store.delete("webhook_id"))},async run(e){return[e.payload.body.node]}});var c=require("./_apRuntimeShim.cjs");var O=(0,c.createAction)({auth:a,name:"list_products",displayName:"List Products",description:"Retrieve a list of all products",audience:"both",aiMetadata:{description:'Lists products in a Lightfunnels store, with optional pagination (limit/cursor) and a Lightfunnels query string to filter, sort, and scope results (e.g. "order_by:id order_dir:desc"); an empty query returns all products in default order. Use to browse the catalog or find products by criteria. Read-only and idempotent.',idempotent:!0},props:{first:c.Property.Number({displayName:"Limit",description:"Number of products to retrieve (default: 10)",required:!1,defaultValue:10}),after:c.Property.ShortText({displayName:"After Cursor",description:"Cursor for pagination (optional)",required:!1}),query:c.Property.ShortText({displayName:"Query",description:'Filter query (e.g., "order_by:id order_dir:desc last_month")',required:!1,defaultValue:"order_by:id order_dir:desc"})},async run(e){let{first:t,after:r,query:i}=e.propsValue;return(await o.makeGraphQLRequest(e.auth,`
      query productsQuery($first: Int, $after: String, $query: String!) {
        products(query: $query, after: $after, first: $first) {
          edges {
            node {
              id
              _id
              uid
              slug
              title
              description
              notice_text
              price
              sku
              file_id
              compare_at_price
              product_type
              thumbnail {
                id
                path
              }
              file {
                id
                title
                size
                path
              }
              tags {
                id
                title
              }
              variants {
                id
                price
                compare_at_price
                sku
                enable_inventory_limit
                inventory_quantity
              }
              inventory_quantity
              enable_inventory_limit
              created_at
              updated_at
            }
            cursor
          }
          pageInfo {
            endCursor
            hasNextPage
          }
        }
      }
    `,{first:t||10,after:r||null,query:i||"order_by:id order_dir:desc"})).data.products}});var v=require("./_apRuntimeShim.cjs");var Q=(0,v.createAction)({auth:a,name:"get_product",displayName:"Get Product",description:"Retrieve a specific product by ID",audience:"both",aiMetadata:{description:"Fetches the full details of a single Lightfunnels product by its node ID, including variants, options, pricing, and related funnels/stores. Use when you already have a product ID and need its complete record; use List Products first if you only have a name or other criteria. Read-only and idempotent.",idempotent:!0},props:{productId:v.Property.ShortText({displayName:"Product ID",description:"The ID of the product to retrieve",required:!0})},async run(e){let{productId:t}=e.propsValue;return(await o.makeGraphQLRequest(e.auth,`
      query productQuery($id: ID!) {
        product: node(id: $id) {
          __typename
          ... on Product {
            __typename
            id
            _id
            uid
            slug
            title
            description
            notice_text
            updated_at
            price
            sku
            file_id
            compare_at_price
            product_type
            shipping_group_id
            price_bundle_id
            thumbnail {
              id
              path
            }
            file {
              id
              title
              size
              path
            }
            options {
              id
              label
              options
              type
              options_types {
                option_id
                value
              }
            }
            tags {
              id
              title
            }
            images_ids
            variants {
              id
              price
              file_id
              image_id
              compare_at_price
              sku
              options {
                option_id: id
                value
              }
              enable_inventory_limit
              inventory_quantity
            }
            order_bump {
              id
              title
              price
              sku
              enabled
              compare_at_price
              description
              image_id
              file_id
            }
            order_bumps {
              id
              order_bump_product_id
              variant_id
              is_checked
              product {
                id
                uid
                title
                description
                price
                compare_at_price
                sku
                file_id
              }
            }
            features {
              id
              title
              description
              image_id
            }
            testimonials {
              id
              name
              position
              comment
              image_id
            }
            faq {
              id
              question
              answer
            }
            enable_custom_options
            custom_options {
              id
              type
              name
              placeholder
            }
            price_bundle {
              id
              items {
                id
                label
                quantity
                discount_value
                discount_type
              }
            }
            default_variant {
              id
              uid: id
              file_uid: file_id
              _id
              price
              image {
                id
                path
              }
              compare_at_price
              sku
            }
            inventory_quantity
            enable_inventory_limit
            funnels {
              id
              uid: id
              name
              slug
            }
            stores {
              id
              uid: id
              name
              slug
            }
            created_at
          }
        }
      }
    `,{id:t})).data.product}});var n=require("./_apRuntimeShim.cjs");var R=(0,n.createAction)({auth:a,name:"create_product",displayName:"Create Product",description:"Create a new product",audience:"both",aiMetadata:{description:"Creates a new product in Lightfunnels with a title, price, and required options and variants arrays (each variant maps option values). Use to add a catalog item; not for updating an existing product. Not idempotent \u2014 each call creates a separate product even with identical input.",idempotent:!1},props:{title:n.Property.ShortText({displayName:"Title",description:"The title of the product",required:!0}),price:n.Property.Number({displayName:"Price",description:"The price of the product",required:!0}),description:n.Property.LongText({displayName:"Description",description:"The description of the product",required:!1}),compare_at_price:n.Property.Number({displayName:"Compare at Price",description:"The original price before discount",required:!1}),sku:n.Property.ShortText({displayName:"SKU",description:"The SKU of the product",required:!1}),options:n.Property.Array({displayName:"Options",description:"Product options like size, color, etc.",required:!0,properties:{id:n.Property.ShortText({displayName:"Option ID",description:"Unique identifier for the option",required:!0}),label:n.Property.ShortText({displayName:"Label",description:'The option label (e.g., "Color", "Size")',required:!1}),options:n.Property.Json({displayName:"Option Values",description:'Available values for this option (e.g., [{"value": "Red"}, {"value": "Blue"}])',required:!0}),type:n.Property.StaticDropdown({displayName:"Type",description:"The type of option",required:!1,options:{disabled:!1,options:[{label:"Text",value:"text"},{label:"Color",value:"color"},{label:"Image",value:"image"}]}})}}),variants:n.Property.Array({displayName:"Variants",description:"Product variants with their details",required:!0,properties:{id:n.Property.ShortText({displayName:"Variant ID",description:"Unique identifier for the variant",required:!0}),sku:n.Property.ShortText({displayName:"Variant SKU",description:"SKU for this specific variant",required:!1}),price:n.Property.Number({displayName:"Variant Price",description:"Price for this variant",required:!1}),compare_at_price:n.Property.Number({displayName:"Variant Compare at Price",description:"Original price for this variant",required:!1}),options:n.Property.Json({displayName:"Variant Options",description:"Option values for this variant (array of objects with id and value pairs)",required:!0})}})},async run(e){let{title:t,price:r,description:i,compare_at_price:s,sku:p,options:f,variants:y}=e.propsValue,C=`
      mutation mutationName($node: InputProduct!) {
        createProduct(node: $node) {
          id
          _id
          title
          description
          price
          compare_at_price
          sku
          options {
            id
            label
            
            type
          }
          variants {
            id
            sku
            price
            compare_at_price       
          }
          created_at
          updated_at
        }
      }
    `,T=(f||[]).map(d=>{let _=(d.options||[]).map(J=>J.value);return{id:d.id,label:d.label||void 0,options:_,type:d.type||"text"}}),L=(y||[]).map(d=>({id:d.id,sku:d.sku||void 0,price:d.price!==void 0?d.price:r,compare_at_price:d.compare_at_price||s,options:(d.options||[]).map(_=>({id:_.id,value:_.value}))})),I={node:{title:t,price:r,description:i||void 0,compare_at_price:s||void 0,sku:p||void 0,options:T,variants:L}};return(await o.makeGraphQLRequest(e.auth,C,I)).data.createProduct}});var w=require("./_apRuntimeShim.cjs");var U=(0,w.createAction)({auth:a,name:"get_order",displayName:"Get Order",description:"Retrieve a specific order by ID",audience:"both",aiMetadata:{description:"Fetches the full details of a single Lightfunnels order by its node ID, including line items, payments, refunds, customer, and shipping/billing addresses. Use when you have an order ID and need its complete record; use List Orders first if you only have other criteria. Read-only and idempotent.",idempotent:!0},props:{orderId:w.Property.ShortText({displayName:"Order ID",description:"The ID of the order to retrieve",required:!0})},async run(e){let{orderId:t}=e.propsValue;return(await o.makeGraphQLRequest(e.auth,`
      query viewOrderQuery($id: ID!) {
        order: node(id: $id) {
          __typename
          ... on Order {
            id
            _id
            total
            subtotal
            discount_value
            normal_discount_value
            bundle_discount_value
            pm_discount_value
            pm_extra_fees
            name
            notes
            email
            phone
            archived_at
            refunded_amount
            paid_by_customer
            net_payment
            original_total
            refundable
            created_at
            cancelled_at
            test
            tags
            shipping
            shipping_discount
            customer {
              id
              full_name
              avatar
              location
            }
            custom
            items {
              __typename
              ... on VariantSnapshot {
                product_id
                id
                _id
                image {
                  path
                  id
                }
                title
                price
                variant_id
                fulfillment_status
                carrier
                tracking_number
                tracking_link
                refund_id
                payment_id
                removed_at
                sku
                custom_options {
                  name
                  key
                  value
                  type
                }
                options {
                  id
                  label
                  value
                }
              }
            }
            payments {
              id
              _id
              total
              sub_total
              created_at
              refunded
              refundable
              price_bundle_snapshot {
                id
                value
                discount_result
                label
              }
              discount_snapshot {
                _id
                id
                type
                code
                value
                discount_result
              }
              refunds {
                id
                _id
                amount
                reason
              }
            }
            shipping_address {
              first_name
              last_name
              email
              phone
              line1
              line2
              country
              city
              area
              zip
              state
            }
            billing_address {
              first_name
              last_name
              email
              phone
              line1
              line2
              country
              city
              area
              zip
              state
            }
            client_details {
              ip
            }
            currency
          }
        }
      }
    `,{id:t})).data.order}});var m=require("./_apRuntimeShim.cjs");var V=(0,m.createAction)({auth:a,name:"list_orders",displayName:"List Orders",description:"Retrieve a list of orders",audience:"both",aiMetadata:{description:'Lists orders in a Lightfunnels store, with optional pagination (limit/cursor) and a Lightfunnels query string to filter, sort, and scope results (e.g. "order_by:created_at order_dir:desc"); an empty query returns all orders in default order. Use to browse orders or find them by criteria. Read-only and idempotent.',idempotent:!0},props:{first:m.Property.Number({displayName:"Limit",description:"Number of orders to retrieve (default: 10)",required:!1,defaultValue:10}),after:m.Property.ShortText({displayName:"After Cursor",description:"Cursor for pagination (optional)",required:!1}),query:m.Property.ShortText({displayName:"Query",description:'Filter query (e.g., "order_by:created_at order_dir:desc")',required:!1,defaultValue:"order_by:created_at order_dir:desc"})},async run(e){let{first:t,after:r,query:i}=e.propsValue;return(await o.makeGraphQLRequest(e.auth,`
      query ordersQuery($first: Int, $after: String, $query: String!) {
        orders(first: $first, after: $after, query: $query) {
          edges {
            node {
              id
              _id
              name
              total
              fulfillment_status
              financial_status
              customer {
                full_name
                id
              }
              cancelled_at
              date: created_at
              formattedDate: created_at(format: "LLL")
              test
              currency
              checkout {
                id
                store {
                  id
                  name
                }
                funnel {
                  id
                  name
                }
              }
              tags
            }
            cursor
          }
          pageInfo {
            endCursor
            hasNextPage
            hasPreviousPage
            startCursor
          }
        }
      }
    `,{first:t||10,after:r||null,query:i||"order_by:created_at order_dir:desc"})).data.orders}});var l=require("./_apRuntimeShim.cjs");var M=(0,l.createAction)({auth:a,name:"cancel_order",displayName:"Cancel Order",description:"Cancel an order",audience:"both",aiMetadata:{description:"Cancels a Lightfunnels order by ID with a required reason, optionally notifying the customer and/or issuing a refund. Use to void an order; the order ID must reference an existing, cancellable order. Mutating and not idempotent \u2014 refund/notification side effects may recur if re-invoked on an already-cancelled order.",idempotent:!1},props:{orderId:l.Property.ShortText({displayName:"Order ID",description:"The ID of the order to cancel",required:!0}),reason:l.Property.ShortText({displayName:"Reason",description:"Reason for cancellation",required:!0}),notifyCustomer:l.Property.Checkbox({displayName:"Notify Customer",description:"Whether to notify the customer",required:!1,defaultValue:!0}),refund:l.Property.Checkbox({displayName:"Refund",description:"Whether to refund the order",required:!1,defaultValue:!1})},async run(e){let{orderId:t,reason:r,notifyCustomer:i,refund:s}=e.propsValue,p=`
      mutation cancelOrderMutation($id: ID!, $reason: String!, $notifyCustomer: Boolean!, $refund: Boolean!) {
        cancelOrder(id: $id, reason: $reason, notifyCustomer: $notifyCustomer, refund: $refund) {
          id
          _id
          name
          cancelled_at
          financial_status
          fulfillment_status
        }
      }
    `,f={id:t,reason:r,notifyCustomer:i??!0,refund:s??!1};return(await o.makeGraphQLRequest(e.auth,p,f)).data.cancelOrder}});var u=require("./_apRuntimeShim.cjs");var G=(0,u.createAction)({auth:a,name:"create_customer",displayName:"Create Customer",description:"Create a new customer",audience:"both",aiMetadata:{description:"Creates a new customer record in Lightfunnels with first/last name, email, phone, marketing-consent flag, and tags. Use to add a contact; not for updating an existing customer. Not idempotent \u2014 each call creates a separate customer even with identical input.",idempotent:!1},props:{firstName:u.Property.ShortText({displayName:"First Name",description:"First name of the customer",required:!0}),lastName:u.Property.ShortText({displayName:"Last Name",description:"Last name of the customer",required:!0}),email:u.Property.ShortText({displayName:"Email",description:"Email of the customer",required:!0}),phone:u.Property.ShortText({displayName:"Phone",description:"Phone number of the customer eg: +1234567890",required:!0}),acceptsMarketing:u.Property.Checkbox({displayName:"Accepts Marketing",description:"Whether the customer accepts marketing communications",required:!0}),tags:u.Property.Array({displayName:"Tags",description:"Tags to associate with the customer",required:!0,properties:{tag:u.Property.ShortText({displayName:"Tag",required:!0})}})},async run(e){let{firstName:t,lastName:r,email:i,phone:s,acceptsMarketing:p,tags:f}=e.propsValue,y=`
      mutation createCustomerMutation($node: InputCustomer!) {
        createCustomer(node: $node) {
          id
          _id
          first_name
          last_name
          full_name
          email
          phone
          accepts_marketing
          tags
          created_at
          updated_at
        }
      }
    `,C=(f||[]).map(I=>I.tag),T={node:{first_name:t,last_name:r,email:i,phone:s,accepts_marketing:p,tags:C}};return(await o.makeGraphQLRequest(e.auth,y,T)).data.createCustomer}});var N=require("./_apRuntimeShim.cjs");var W=(0,N.createAction)({auth:a,name:"get_customer",displayName:"Get Customer",description:"Retrieve a specific customer by ID",audience:"both",aiMetadata:{description:"Fetches a single Lightfunnels customer by its node ID, including contact details, location, order count, and expenses. Use when you have a customer ID and need their record; use List Customers first if you only have other criteria. Read-only and idempotent.",idempotent:!0},props:{customerId:N.Property.ShortText({displayName:"Customer ID",description:"The ID of the customer to retrieve",required:!0})},async run(e){let{customerId:t}=e.propsValue;return(await o.makeGraphQLRequest(e.auth,`
      query CustomerQuery($id: ID!) {
        node(id: $id) {
          ... on Customer {
            id
            _id
            first_name
            last_name
            full_name
            email
            phone
            avatar
            location
            expenses
            orders_count
            created_at
            updated_at
          }
        }
      }
    `,{id:t})).data.node}});var h=require("./_apRuntimeShim.cjs");var F=(0,h.createAction)({auth:a,name:"list_customers",displayName:"List Customers",description:"Retrieve a list of customers",audience:"both",aiMetadata:{description:'Lists customers in a Lightfunnels store, with optional pagination (limit/cursor) and a Lightfunnels query string to filter, sort, and scope results (e.g. "order_by:created_at order_dir:desc"); an empty query returns all customers in default order. Use to browse contacts or find them by criteria. Read-only and idempotent.',idempotent:!0},props:{first:h.Property.Number({displayName:"Limit",description:"Number of customers to retrieve (default: 10)",required:!1,defaultValue:10}),after:h.Property.ShortText({displayName:"After Cursor",description:"Cursor for pagination (optional)",required:!1}),query:h.Property.ShortText({displayName:"Query",description:'Filter query (e.g., "order_by:created_at order_dir:desc")',required:!1,defaultValue:"order_by:created_at order_dir:desc"})},async run(e){let{first:t,after:r,query:i}=e.propsValue;return(await o.makeGraphQLRequest(e.auth,`
      query customersQuery($first: Int, $after: String, $query: String!) {
        customers(first: $first, after: $after, query: $query) {
          edges {
            node {
              id
              _id
              avatar
              email
              full_name
              phone
              updated_at
              created_at
              location
            }
            expenses
            orders_count
            cursor
          }
          pageInfo {
            endCursor
            hasNextPage
          }
        }
      }
    `,{first:t||10,after:r||null,query:i||"order_by:created_at order_dir:desc"})).data.customers}});var k=require("./_apRuntimeShim.cjs");var z=(0,k.createAction)({auth:a,name:"get_funnel",displayName:"Get Funnel",description:"Retrieve a specific funnel by ID",audience:"both",aiMetadata:{description:"Fetches a single Lightfunnels funnel by its node ID, returning its name, slug, and published status. Use when you have a funnel ID and need its record. Read-only and idempotent.",idempotent:!0},props:{funnelId:k.Property.ShortText({displayName:"Funnel ID",description:"The ID of the funnel to retrieve",required:!0})},async run(e){let{funnelId:t}=e.propsValue;return(await o.makeGraphQLRequest(e.auth,`
      query FunnelQuery($id: ID!) {
        node(id: $id) {
          ... on Funnel {
            id
            _id
            name
            slug
            published
            created_at
            updated_at
          }
        }
      }
    `,{id:t})).data.node}});var X=(0,E.createPiece)({displayName:"Lightfunnels",auth:a,minimumSupportedRelease:"0.36.1",logoUrl:"https://cdn.activepieces.com/pieces/lightfunnels.png",categories:[D.PieceCategory.SALES_AND_CRM,D.PieceCategory.COMMERCE],authors:["aminefrira","sanket-a11y"],actions:[O,Q,R,U,V,M,G,W,F,z],triggers:[$,x]});0&&(module.exports={lightfunnels});
