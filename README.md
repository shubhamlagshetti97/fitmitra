# AI Fitness & Nutrition Tracker: Web App (Supabase + Gemini)

A private, invite-only web app. Each person logs in with an email and password you create, sets their goal, plans a week of meals (including fasting days), logs their day, and taps **Analyse** to get calories, macros, micronutrients, gaps and local food suggestions from Google Gemini.

Nobody can sign up on their own, and nobody can see anyone else's data.

> **Disclaimer:** This is a personal project for general guidance. Numbers are AI estimates, not medical advice. Talk to a doctor or registered dietitian before major diet changes.

---

## Architecture

```
Browser (static page on free hosting)
   │  login (email + password)            ┌──────────────────────────────┐
   ├────────────────────────────────────► │ Supabase Auth                │  invite-only, no public sign-up
   │  read / write own rows               ├──────────────────────────────┤
   ├────────────────────────────────────► │ Postgres + Row Level Security│  each user sees only their rows
   │  "Analyse", "Generate targets/plan"  ├──────────────────────────────┤
   └────────────────────────────────────► │ Edge Function "gemini"       │──► Google Gemini API
                                          │  (holds the secret API key,  │
                                          │   daily limit per user)      │
                                          └──────────────────────────────┘
```

Key design choices:

- **The Gemini key never reaches the browser.** It lives as a secret in the Edge Function.
- **Row Level Security** is enforced by the database itself, so even a bug in the page cannot leak another person's data.
- **Calories and macros are calculated by code** (Mifflin-St Jeor, activity, goal). Gemini handles micronutrient targets, meal estimates, planning and suggestions, and replies in strict JSON.
- **A daily request limit per user** protects your Gemini bill (default 80 AI calls per user per day).
- **The weekly plan is generated one day per request**, with live progress, so each call stays fast.

## Features

- Mobile-first design with bottom navigation, light and dark mode, and clear status messages
- Invite-only login (you create the accounts), plus an **admin dashboard** for you
- Profile and automatic targets: BMR, maintenance, target calories, protein, carbs, fat, fibre, water, and micronutrient targets with local food sources
- **Outlook for 1 month, 3 months, 6 months and 1 year**: expected weight range if you stay consistent, with what you may notice at each stage
- Weekly eating pattern as compact rows: day types (Veg, Non-veg, Egg day, Fasting, Flexible) and per-meal modes (Normal, Light, Light fasting food, Skip). Diet type supports "Both veg and non-veg"
- **Plan only the days you choose** (all days, weekdays, weekend, fasting days, not planned yet, or any ticks), with retry for days that failed
- 7-day meal plan with portions and nutrition per meal, day totals, gaps against that day's target, and warnings for consecutive low-protein days
- Daily log with one-click analysis, **grouped by month and by year**, judged against that weekday's planned pattern
- **Progress tab**: daily weight and waist, trend charts, change since start, and distance to target. The daily analysis uses your measurements and comments on your trend
- **Download everything as an Excel file** (profile, targets, meal plan, daily log, measurements)
- Friendly error messages, for example "The AI service is very busy right now. Your data is saved. Please try again in a minute."
- Change password, delete all my data

## Cost

| Part | Cost |
|---|---|
| Static hosting (Cloudflare Pages, GitHub Pages or Netlify) | Free tier |
| Supabase (auth, database, functions) | Free plan |
| Gemini API | Pay per use, a fraction of a cent per analysis |

Limits and prices change, so check the current Supabase and Gemini pricing pages before you rely on them. Things to know about the Supabase free plan: a project pauses after a week without activity (you can resume it from the dashboard), and automatic backups are not included. The "Download my data" button gives each user their own backup.

### Gemini billing and privacy (important)

A Gemini **app** subscription (for example one bundled with a phone recharge) is separate from **Gemini API** billing. For the API, check your key in [Google AI Studio](https://aistudio.google.com/api-keys): if the project is on the free tier, Google's pricing page says free-tier content may be used to improve its products, while the paid tier says it is not. If other people's food and health data will pass through your key, either enable billing on the API project (the cost is small) or tell your users clearly.

---

## Setup (about 30 minutes)

### 1. Create the Supabase project
1. Sign up at https://supabase.com and click **New project**. Pick a name, a strong database password, and a region close to you.
2. Wait about two minutes while it is created.

### 2. Create the tables
1. Open **SQL Editor > New query**.
2. Paste the whole of `supabase/schema.sql` and click **Run**. It should say "Success". If you already ran an older version, run this one too. It only adds what is missing and keeps your data. Supabase may warn about "destructive operations" because of `drop policy` lines. They only replace access rules.

### 3. Make it invite-only
1. Open **Authentication** and find the sign-in settings (labelled **Sign In / Providers**, then **Email**).
2. Turn **off** "Allow new users to sign up".
3. Optionally raise the minimum password length to 8 or more.

### 4. Deploy the two functions
There are two functions: `gemini` (the AI work for users) and `admin` (your dashboard). Use either the dashboard or the command line.

**Dashboard way (do this once for each function)**
1. Open **Edge Functions > Deploy a new function > Via Editor**.
2. Name the first one exactly `gemini` and paste the whole of `supabase/functions/gemini/index.ts`. Deploy. Leave "Verify JWT" on.
3. Do the same again with the name `admin` and `supabase/functions/admin/index.ts`.
4. Open **Edge Functions > Secrets** (or Project Settings > Edge Functions) and add:

| Secret | Value | Needed? |
|---|---|---|
| `GEMINI_API_KEY` | your AI key (see "Changing the AI model or key" below) | yes |
| `GEMINI_MODEL` | for example `gemini-3.5-flash-lite` | optional |
| `ADMIN_EMAILS` | your email, or several separated by commas | yes, for the dashboard |
| `DAILY_LIMIT` | AI requests per user per day, for example `80` | optional |
| `ADMIN_TZ` | timezone for "today" in the dashboard, default `Asia/Kolkata` | optional |
| `PRICE_IN_PER_M`, `PRICE_OUT_PER_M` | your model's price per million tokens, for cost estimates | optional |

**Command line way**
```bash
npm install -g supabase
supabase login
supabase link --project-ref YOUR-PROJECT-REF
supabase secrets set GEMINI_API_KEY=your-key-here ADMIN_EMAILS=you@example.com
supabase functions deploy gemini
supabase functions deploy admin
```

### 5. Connect the web page
1. In Supabase open **Project Settings > API Keys**.
2. Copy the **publishable key** (it starts with `sb_publishable_`). If you see a **Create new API keys** button, click it first. Older projects may instead show a legacy **anon** key (starts with `eyJ`) on the **Legacy API Keys** tab. That works too, but Supabase is phasing the legacy keys out.
3. Copy the **Project URL** (it looks like `https://abcdxyz.supabase.co`). It is on the **Data API** settings page, or behind the **Connect** button on the project home.
4. Put both into `web/config.js`.

The publishable key is designed to be public. Never put a **secret** key, the `service_role` key or your Gemini key anywhere in `web/`.

### 6. Host the page
Upload the `web` folder to any static host.

- **Cloudflare Pages:** Workers & Pages > Create > Pages > Upload assets, then drag in the `web` folder.
- **GitHub Pages:** GitHub Pages can only serve from the repository root or a `docs` folder, so rename `web` to `docs`, push, then Settings > Pages > Deploy from a branch > `/docs`.
- **Netlify:** drag the `web` folder onto the Netlify "Deploy manually" area.

You get a free web address. Open it to confirm the login page appears.

### 7. Add your friends
1. In Supabase open **Authentication > Users > Add user > Create new user**.
2. Enter their email and a temporary password, and tick **Auto Confirm User**.
3. Send them the web address, their email and the temporary password.
4. They log in and change the password under **Profile & targets > Account & data**.

Create your own account the same way and test the whole flow before inviting anyone.

---

## Admin dashboard

Open `admin.html` on your web address, or press the **🛠️ Admin** button that appears in the app header for admin accounts. You must be logged in with an email listed in the `ADMIN_EMAILS` secret.

It shows:
- **Totals:** users, users active in the last 7 days, AI calls today, 7 days and 30 days, failed-call rate, and an estimated AI cost
- **A chart** of AI calls per day for the last 30 days, with failed calls in red
- **A user table** (sortable, searchable): joined, last seen, days active, logs, analysed days, calls today, 7 days and total, errors, estimated cost, and whether they finished setup (T = targets, P = meal plan, L = first log)
- **User actions:** add a user (with a ready-to-send message), reset a password, delete a user and all their data
- **Recent AI errors** with the technical detail users never see
- **AI settings** (read only): provider, model, whether a key is set, daily limit

"Days active" counts the distinct days on which a user saved an entry or measurement or made an AI call.

## Changing the AI model or key

Everything about the AI lives in **secrets**, not in the code, so changing it needs **no code change and no redeploy** for most cases. Open **Edge Functions > Secrets** in Supabase, edit the value, and the next request uses it.

| You want to... | Change this secret |
|---|---|
| Use a different Gemini model | `GEMINI_MODEL` (or `LLM_MODEL`) |
| Use a new Gemini key | `GEMINI_API_KEY` (or `LLM_API_KEY`) |
| Switch to OpenAI | `LLM_PROVIDER=openai`, `LLM_API_KEY`, `LLM_MODEL` |
| Switch to Anthropic (Claude) | `LLM_PROVIDER=anthropic`, `LLM_API_KEY`, `LLM_MODEL` |
| Use OpenRouter, Groq, Together or another OpenAI-compatible service | `LLM_PROVIDER=openai`, `LLM_BASE_URL=https://.../v1`, `LLM_API_KEY`, `LLM_MODEL` |
| Fix a service that rejects JSON mode | `LLM_JSON_MODE=off` |
| Make the dashboard cost estimate match | `PRICE_IN_PER_M`, `PRICE_OUT_PER_M` |

`LLM_API_KEY` and `LLM_MODEL` take priority over `GEMINI_API_KEY` and `GEMINI_MODEL` when both exist. After changing a secret, press Analyse once on your own account to test it, then look at **Recent AI errors** in the dashboard.

Notes:
- All the AI code is in one place, `callLLM` in `supabase/functions/gemini/index.ts`. Adding another provider means adding one small function there.
- The prompts ask for JSON only. Very small or older models may answer badly, so test with a few days of data after switching.
- Different models have different prices and different privacy terms. Check them before sending other people's data through a new provider.

## How people use it

1. **Targets:** fill in the details and press **Save & calculate my targets**. Scroll down for vitamins, minerals and the outlook for 1, 3, 6 and 12 months.
2. **Meal plan:** set each day's type and meals, tick the days to plan, press **Generate plan for N days**.
3. **Daily log:** add the day's workout, meals and optional weight and waist, then **Save & analyse**. Browse by month or year.
4. **Progress:** add weight and waist any day and watch the trend charts.

## Sharing with friends who are not technical

Your friends only need the web address, their email and a temporary password. They never see Supabase, keys or code.

**What you do for each friend (2 minutes)**
1. In Supabase open **Authentication > Users > Add user > Create new user**.
2. Enter their email and a temporary password, and tick **Auto Confirm User**.
3. Send them the message below.

**Message to send (WhatsApp or SMS)**
```
Hi! I built a free app that tracks your workouts and meals and tells you what nutrition you're missing.

1. Open: https://YOUR-APP-ADDRESS
2. Log in with
   Email: their-email@example.com
   Password: TEMPORARY-PASSWORD
3. Go to the Profile tab, change your password (bottom of the page), and fill in your details.
4. Tap "Save & calculate my targets". Then plan your week in "Meal plan", and log each day in "Daily log".

Tip: on your phone, open the link in Chrome (Android) or Safari (iPhone), tap the menu, and choose "Add to Home Screen". It then opens like a normal app.
Your entries are private to your login.
```

**Add to Home Screen (so it feels like an app)**
- Android (Chrome): menu with three dots, then "Add to Home screen" or "Install app".
- iPhone (Safari): Share button, then "Add to Home Screen".

**Be open with friends about**
- You, as the owner, can technically see stored data in the database dashboard. Say so, and offer to delete anything on request.
- Food and health details are sent to Google Gemini for analysis.
- The numbers are estimates, not medical advice.

**Removing someone:** delete their user under Authentication > Users. Their data is deleted too.

## How targets are calculated

| Item | Method |
|---|---|
| BMR | Mifflin-St Jeor |
| Maintenance | BMR x activity factor (lifestyle base + 0.04 per workout day, capped at 1.9) |
| Calories | Fat loss -20%, recomposition -5%, maintenance 0%, muscle gain +10%, with a safety floor (1500 kcal men, 1200 kcal women) |
| Protein | 1.8 g/kg (1.4 for maintenance) on a reference weight: the target weight if set, otherwise an adjusted weight when BMI is 25 or more. Capped at 35% of calories |
| Fat / Carbs / Fibre | 25% of calories / the remainder / 14 g per 1000 kcal |
| Water | 33 ml per kg, limited to 2 to 3.5 litres |
| Fasting days | About 15% fewer calories and 20% less protein, with other days making up the difference so the weekly average matches the goal |

## Security notes

- Row Level Security is on for every table. Policies allow a user to read and write only rows where `user_id` equals their own id.
- The usage counter and the AI call log (`api_log`) can only be changed by the server functions. Normal users cannot read them.
- The admin dashboard works only for emails in the `ADMIN_EMAILS` secret, and the check happens on the server, not in the page.
- The page escapes all user and AI text before showing it.
- As the project owner you can technically see stored data in the Supabase dashboard. Tell your users, and respect their privacy.
- To remove someone, delete their user under Authentication > Users. Their data is deleted with them.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Not configured" on the page | Fill in `web/config.js` |
| "Invalid login credentials" | Check the email and password, and that **Auto Confirm User** was ticked |
| "Server error ... Is the gemini function deployed?" | The function name must be exactly `gemini` |
| "Invalid JWT" when pressing a Gemini button | Open Edge Functions > gemini > Details and switch **Verify JWT** off, then redeploy. The function already checks the logged-in user itself, so this is safe |
| "Server is missing GEMINI_API_KEY" | Add the secret in Edge Functions > Secrets |
| "The AI service is not set up correctly" | The AI key is wrong or missing. Check the key secret, then look at Recent AI errors in the admin dashboard |
| "AI is very busy" or "Too many AI requests" | The AI provider is overloaded. Wait a minute and press the button again. Failed plan days have a Retry button |
| "The AI model is not available" | The model name was retired. Change the `GEMINI_MODEL` or `LLM_MODEL` secret |
| "You have reached today's limit" | Raise the `DAILY_LIMIT` secret, or wait until tomorrow |
| "Please save your profile first" | Press **Save & generate my targets** in the Profile tab |
| Page loads but saving fails, or "The database needs an update" | Run the newest `schema.sql` again in the SQL Editor |
| Admin page says "Admins only" | Add your email to the `ADMIN_EMAILS` secret (no spaces around it, commas between several) |
| Admin page says the function is not deployed | Deploy a function named exactly `admin` |
| Project paused | Open the Supabase dashboard and click **Restore** |

Function logs are under **Edge Functions > gemini > Logs**.

## Limitations

- Calorie and nutrient values are LLM estimates, typically within 10 to 20 percent. Exact portions improve accuracy.
- No password reset email: you reset passwords from the dashboard.
- The plan is a starting point. Adjust it to your real routine.

## Ideas for future work

- Grocery list from the weekly plan
- A food database so nutrition values are looked up once and reused
- Weight and waist trend chart with automatic calorie adjustment
- Weekly summary of repeatedly low micronutrients

## Project structure

```
webapp/
├── README.md
├── supabase/
│   ├── schema.sql                  # tables, Row Level Security, usage limiter, admin statistics
│   └── functions/
│       ├── gemini/index.ts         # Edge Function: targets, meal plan, analysis (any AI provider)
│       └── admin/index.ts          # Edge Function: admin dashboard data and user management
└── web/
    ├── index.html                  # the whole app (no build step)
    ├── admin.html                  # admin dashboard
    └── config.js                   # your Supabase URL and public key
```

## Tech stack

Supabase (Postgres, Auth, Row Level Security, Edge Functions on Deno), TypeScript, vanilla JavaScript, SheetJS for Excel export, a provider-neutral LLM layer (Gemini, OpenAI-compatible and Anthropic), static hosting.

## Resume bullets (pick what fits)

- Built and deployed a multi-user, invite-only AI nutrition tracker on Supabase and Gemini, serving friends from a free-tier stack (static hosting, Postgres, serverless functions).
- Enforced per-user data isolation with Postgres Row Level Security, so each user can read and write only their own rows at the database level.
- Kept the Gemini API key server-side in a serverless Edge Function that verifies the user's JWT and applies a per-user daily usage limit via a security-definer SQL function.
- Combined deterministic formulas (Mifflin-St Jeor, activity and goal adjustments) for calorie and macro targets with an LLM using strict JSON output for micronutrients, meal analysis and weekly planning, with fasting-aware calorie distribution.
- Added retry with backoff, response validation, live progress and colour-coded status feedback, plus data export and delete-my-data for privacy.
