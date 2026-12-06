# Miyar

**معيار**

*Miyar* (معيار) is Arabic for a measure, standard or benchmark: the thing every dashboard tracks.

A self-service business intelligence app that runs entirely in the browser. It's a single HTML file, with no server, no build step and no account.

**Live app:** https://arorasahil29.github.io/Miyar/

## Run it

- **Locally:** double-click `index.html`, or serve the folder with any static server, e.g. `python3 -m http.server 8080`, then open http://localhost:8080.
- **Online:** upload `index.html` to any static host: GitHub Pages, Netlify, Vercel, Cloudflare Pages, S3, or an intranet web server.

It needs an internet connection the first time, to load these libraries from cdnjs: ECharts (charts), SheetJS (Excel), pdf.js (PDF import), jsPDF and html2canvas (PDF export). To run fully offline, download those files and change the URLs in the `<script>` tag and in the `LIBS` object near the top of the main script.

## Features

- Import Excel, PDF tables, CSV/TSV, JSON and HTML tables, with a preview before loading
- 28 visual types: charts, KPI cards, tables, matrix, slicers, gauges, maps, Sankey diagrams, calendar heatmaps and more
- **Map**: bubbles for cities (a built-in list of Saudi, Gulf and major world cities, in English and Arabic) or for latitude/longitude columns, and shaded countries for country names; works offline, with no map service
- **3D globe and 3D map**: columns rising from each place on a globe you can turn, or on a tilted 3D map of the region; height is the first value and colour the second; offline (ECharts GL is bundled in the secured build)
- **Ask Sahil**: a built-in assistant that answers questions about the data in English or Arabic, with charts; a bubble in the corner shows an example question from the current report, and clicking it asks it
- **Semantic model, built automatically**: on import, every column gets a role (ID, category, place, date, time, amount, rate, yes/no flag, text) with how to summarise it, its format and whether lower is better; lookup sheets are linked to the main data by matching keys (choose **One semantic model** when picking two or more sheets, add more tables or link by hand in the Model view, or ask Sahil "create a semantic model from Sales, Products and Branches"); ready-made measures (such as *Number of employees*) and drill-down hierarchies are added; each decision has a reason. **View model** (Fields pane, Data dialog or phone menu) shows a diagram and lets you change anything. Ask Sahil can build, explain and correct it ("create a semantic model", "treat Check In as text", "Absences is lower is better")
- **Time intelligence**: every value in a visual has a **Time** option (previous period, same period last year, their difference and % change, year / quarter / month to date, rolling 3 and 12 months, running total) that follows the context: each month in a chart by month, each bar, the chosen dates. A **date range** in the selection bar (last 7/30 days, this or last month, last 3 months, this or last quarter, year to date, last 12 months, last year, custom) with **Compare to** previous period or same period last year: cards show the change, charts add the comparison as a second series, tables add % change columns, and the highlights report it. Ask Sahil understands "year to date revenue vs last year", "profit last quarter by region", "rolling 3 months" and "running total"
- **Forecast & what-if**: projects any measure for the next 3, 6 or 12 months with a likely range, and plans "what if" changes, such as people taking more leave and its effect on days worked, team and department availability, and leave allowances
- **Highlights**: a moving strip of insights the cards don't show: the biggest movers, recent months against earlier ones, streaks and records, best and weakest against the average, concentration, your selection against everyone, and next month's forecast. Click one to filter the report
- **What changed since last time**: Miyar saves a snapshot of each report's figures the first time you open it each day, and you can save named ones before a meeting. The **Changes** button compares the report now with any snapshot, or with a date picked from a calendar (the snapshot from that day, or the report rebuilt from the rows dated up to it): new data, headline figures, biggest moves, where changes came from, corrections to earlier months, and new or missing people or items. Snapshots stay in the browser and hold figures only, never rows
- **Detailed report behind any number**: click a figure on a card, a table or matrix cell, or a total (or right-click a chart and choose **Open detailed report**) to see the rows that make it up as a table, with search, sorting, grouping, a switch between rows that count and all rows in context, and export to Excel. **Back** or Esc returns to the page; it also shows the figure by month and has its own ▶ Play and Present
- **Play the timeline**: ▶ Play steps the whole report through its months, with charts animating and figures counting up; pause, drag to any month, change speed, and switch between "up to the month" and "this month only"
- **Present**: a full-screen briefing built from the report (headline figures, trend, best and weakest, what changed, forecast, what-if, takeaways), read aloud in English or Arabic with captions; arrow keys, Space to pause, M for voice, Esc to exit
- **Arqo, the mobile companion**: the **Arqo** button (phone menu: **Arqo on your phone**) shows the open dataset the way [Arqo](https://github.com/arorasahil29/arqo), the phone app for small teams, shops and schools, shows it: an animated phone with the key numbers, who needs attention and ready-to-send messages. It runs Arqo's own report engine in the browser, can open another file without adding it to Miyar, and has a QR code to get Arqo on a phone. Arqo stays its own app: **Open this report in Arqo** gives it the report's rows (with the current selections) as a CSV file. On a computer, Miyar copies the report as a table (with its name on the first line) and opens Arqo's web page; in Arqo, **Paste a table** and Ctrl+V opens the same report. Where the browser keeps the two tabs connected (both apps hosted by you), Arqo receives it directly, with no paste. On a phone, the share sheet hands a CSV file to the Arqo app. The secured build copies the report and opens nothing. **Save it as a file instead** is always offered. Nothing is uploaded on any path. From there people use Arqo with their own sheets and photos The engine is built from the Arqo repository with `npm run engine:build` and pasted into `index.html` as its own script
- **Employee attendance sample**: 18 fictional employees, three per department, in Dubai, Abu Dhabi and Sharjah, plus an employee list (grade, manager, join date, contract) linked on Employee ID, with daily attendance for January to October 2026 (Monday to Friday, UAE public holidays excluded); opens on first start, with a multi-select employee filter and a map of attendance by location
- Company sign-in (Microsoft Entra ID, Google, Okta, Keycloak or any OpenID Connect provider), shared reports, roles and an activity log with **Miyar server**. See [server/README.md](server/README.md)
- **Sign-in page** that shows off what Miyar does while people sign in. Besides company sign-in, an administrator can turn on **email sign-in with one-time codes** (no passwords): staff sign up with their work address, and guests with a personal address once an administrator approves them. Without a server, the app opens on this page with a demo account filled in (`demo@miyar.ae` / `Miyar@2026`); **Sign in** opens the attendance overview. The demo account is only a walkthrough: it protects nothing, because everything is already in your browser. **See those options** on the page, or **Report → Preview the sign-in page**, shows the company and email sign-in a server offers.
- Live data sources through **Miyar Gateway**: SAP HANA, SAP S/4HANA and BW (OData), Oracle, Databricks, Snowflake, BigQuery, SQL Server, Azure Synapse, PostgreSQL, Redshift, MySQL and OData feeds. See [gateway/README.md](gateway/README.md)
- Cross-filtering, drill-down hierarchies, drill-through detail pages, calculated fields
- Multiple reports and pages, undo/redo/reset, light and dark themes, phone layout
- Export to PDF and Excel

## Run it for your organisation (Docker)

Miyar server adds company sign-in (any OpenID Connect provider) and optional email sign-in, shared reports and datasets, roles and an activity log. It runs anywhere Docker runs.

```bash
cp .env.example .env                                            # secrets and sign-in settings
cp gateway/connections.example.json gateway/connections.json    # optional: live data sources
docker compose up -d --build
```

This starts four pieces: the Miyar server (web app and API), PostgreSQL, and Miyar Gateway for live data. The same setup runs on a company server or in any cloud that runs containers: AWS ECS or App Runner, Azure Container Apps, Google Cloud Run, or Kubernetes. Setup for Microsoft Entra ID, Google, Okta and Keycloak is in [server/README.md](server/README.md).

## Secured build (for regulated or confidential environments)

[`secure/`](secure/) is the same app with every library and font included and a strict security policy. The page can load files and send requests only to the site that serves it, so no data can leave for another site. Every file is listed with its SHA-256 hash in `secure/SHA256SUMS`. The Docker image serves this build.

- Try it: https://arorasahil29.github.io/Miyar/secure/
- Check the files: `cd secure && sha256sum -c SHA256SUMS`
- Rebuild from source: `cd tools && npm ci && npm run build:secure`
- For your security or compliance team: [SECURITY.md](SECURITY.md)

## Where data is kept

- **With Miyar server:** reports, dataset details, users and the activity log are in your PostgreSQL database; dataset rows are in your storage (a Docker volume or an S3 bucket). Live data from SAP, Oracle, Databricks and others stays in those systems and is read through the gateway when someone loads or refreshes it.
- **Without a server** (opening `index.html` directly or from GitHub Pages): everything stays in the user's own browser (`localStorage`). Nothing is uploaded, nothing is shared, and clearing site data removes it.

## Ask Sahil

Ask Sahil is Miyar's built-in assistant. Type a question in English or Arabic and it answers from the data in the report:

- totals, averages and counts ("What is the total revenue?", "كم عدد الطلبات؟")
- top and bottom performers ("Top 5 products by profit", "أي منطقة لديها أقل مبيعات؟")
- trends, best and worst periods ("Revenue by month", "Best month for profit")
- comparisons and growth ("Compare 2024 and 2025", "Compare Riyadh and Jeddah", "هل نمت المبيعات؟")
- shares, filters by value, year, quarter or month ("Revenue in Riyadh in Q4 2025")
- follow-ups ("and for 2024?", "وماذا عن جدة؟") and page summaries
- charts it can add to the page, and filters it can apply to the report

It works entirely in the browser: no AI service, no API key, no cost, and no data leaves the page. It matches the words of the question to the report's columns, values and dates, so it understands questions about the data in front of it rather than open-ended conversation.

## License

MIT. See [LICENSE](LICENSE).
