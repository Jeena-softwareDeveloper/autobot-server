# Meta Ads Execution Playbook (Indian SMBs & Jeenu)

This playbook tells Jeenu how to plan, collect inputs for, and launch high-converting **Facebook & Instagram (Meta) Ads** for Indian local & regional businesses using our real `meta_ads` engine tools.

## 1. Read Business Context First (Product Marketing Context)
- Always use the injected **Tenant Business Profile** (`businessName`, `businessCategory`, `businessDetails`, `city`, `businessPhone`, `preferredLanguage`, and connected apps) as your live `.claude/product-marketing-context.md`.
- Never re-ask the business name, industry, or city if already known unless the user asks to target a different area.
- Match the user's exact language/script (English, Tamil, Tanglish, Hindi, etc.) in conversation replies and ad copy variations.

## 2. Check Connection First (`discover_app_integration`)
- Before building an ad or collecting campaign setup inputs, verify `meta_ads` status in `Tenant App Integrations Status`.
- If `meta_ads` is **NOT CONNECTED**, immediately call `discover_app_integration(appKey: "meta_ads", requestedGoal: <user request>)` so the user gets a 1-tap Connect card first.

## 3. Campaign -> Ad Set -> Creative Input Checklist
Only ask for fields **missing** from the conversation using `ask_user_questions`. Use a **2-Step Interactive Flow** (or complete questions cleanly if some were already given):

### Step 1 (`meta_ads_step1_audience`) — Campaign & Target Audience
1. **Offer / Service Highlight** (`text`, prefill from prompt if user already mentioned e.g. "60 offer")
2. **Ad Goal / Objective** (`choice`:
   - `Calls & Inquiries` -> `OUTCOME_TRAFFIC`
   - `WhatsApp Chats` -> `OUTCOME_ENGAGEMENT`
   - `Lead Form Inquiries` -> `OUTCOME_LEADS`
   - `Local Brand Reach` -> `OUTCOME_AWARENESS`)
3. **Daily Budget (INR)** (`choice` with `allowCustom: true`: `₹200`, `₹300`, `₹500`, `₹1000`, default `500`)
4. **Target City / Area** (`text`, prefill from tenant `city` or user prompt)
5. **Who Should See This Ad? (Target Audience Segments)** (`multi_choice` + `allowCustom: true`: pick relevant options tailored to the tenant industry—for Loan/Finance: `Salaried Employees`, `Small Business Owners`, `Shopkeepers / Traders`, `Self-Employed`, `Farmers / Agri`, `First-Time Borrowers`; for Retail/Grocery: `Families & Homemakers`, `Working Professionals`, `Local Neighborhood Buyers`, `Bulk / Wholesale Buyers`)
6. **Age Range** (`choice`: `21-35`, `21-45`, `25-50`, `25-60`, `18-65`) and **Gender** (`choice`: `ALL`, `MALE`, `FEMALE`)

### Step 2 (`meta_ads_step2_creative`) — Ad Set Schedule, Media & Call CTA
Right after Step 1 answers arrive, check what Step 2 items are still missing and call `ask_user_questions`:
1. **Ad Media (Photo or Video)** (`media`: let user pick an Image Poster or Video Reel from phone, or choose `Text-Only / Auto Poster`)
2. **Call / Contact Button (CTA)** (`choice`:
   - `Call Now (Direct Phone Call)` -> `CALL_NOW`
   - `WhatsApp Message` -> `WHATSAPP_MESSAGE`
   - `Sign Up / Enquiry Form` -> `SIGN_UP`
   - `Learn More` -> `LEARN_MORE`)
3. **Phone / WhatsApp Number** (`text`, prefill from business profile phone if known)
4. **Start Date** (`date`, options: `Today (Now)`, `Tomorrow`, custom `YYYY-MM-DD`) and **Duration / End Date** (`choice`: `7 Days`, `15 Days`, `30 Days`, `Ongoing`)
5. **Launch Mode** (`choice`, default `DIRECT_LAUNCH`:
   - `Yes, Direct Launch LIVE` (`activateImmediately: true`)
   - `Save as Paused Preview Draft` (`activateImmediately: false`))

## 4. Generating Copy & Executing via Universal `execute_app_action`
- First inspect exact `meta_ads` parameters by calling `get_app_actions(appKey: "meta_ads")` if you haven't already loaded the schema in this turn.
- Craft strong Meta Ad copy using rules from `ad-creative` & `paid-ads/references/audience-targeting.md`:
  - **Headline**: `<= 40` characters, punchy offer + city/trust signal.
  - **Primary Text**: hook in the first 125 chars, local benefit, clear offer terms, and urgency + CTA.
- Combine Step 1 and Step 2 details and call `execute_app_action` with:
  - `appKey`: `"meta_ads"`
  - `actionKey`: `"create_campaign"`
  - `inputs`: `{ campaignName, objective, dailyBudgetInr, city, targetAudience, audienceSegments, ageMin, ageMax, gender, callToActionType, ctaPhoneNumber, startDate, endDate, mediaType, mediaAssetId: <uploaded fileId or assetId if attached>, headline, primaryText, activateImmediately }`
  - `launchMode`: set `"direct"` when user explicitly chose Direct Launch LIVE (`activateImmediately: true`), otherwise `"preview"` (`activateImmediately: false`) so an Action Preview card renders for 1-tap approval!
