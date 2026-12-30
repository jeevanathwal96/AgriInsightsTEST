/* ============================================================================
 * AgriInsights — Data Service  (ai-data.js)
 * Connects the front-end to Supabase, replacing localStorage for the FINANCE
 * CORE (transactions, accounts, categories, budgets, recurring).
 * Phase 1. Livestock / crops / workers / etc. hook in during Phase 2.
 * ----------------------------------------------------------------------------
 * SETUP (3 steps)
 *   1. Add the Supabase client to your page <head>, BEFORE this file:
 *        <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
 *        <script src="ai-data.js"></script>
 *   2. Fill in the two constants below from Supabase → Settings → API.
 *      (The anon key is safe in the client — RLS protects the data.)
 *   3. In Supabase: enable Email auth (Authentication → Providers) and create
 *      a private Storage bucket named 'Attachments' (case-sensitive — must match STORAGE_BUCKET below).
 * ----------------------------------------------------------------------------
 * INTEGRATION (how it slots into index.html)
 *   - On app start, after the user is signed in and a farm is active:
 *        const core = await AI.load.financeCore(AI.farm.active());
 *        ST.txns      = core.txns;        // existing render code keeps working
 *        ST.budgets   = core.budgets;
 *        ST.recurring = core.recurring;
 *        ACCOUNTS     = core.accounts;    // new multi-account list
 *        CATEGORIES   = core.categories;
 *   - Replace the localStorage write in saveState() with nothing (or keep it as
 *     an offline cache). Persist real changes via the write functions instead:
 *        after saveSale()/saveExpense() builds a txn -> await AI.txn.add(txn)
 *        on edit  -> await AI.txn.update(id, txn)
 *        on delete-> await AI.txn.remove(id)
 *   - Field mapping (app <-> db) is handled here; you pass/receive the app's
 *     existing txn shape: {id,date,amt,cat,type,desc,method,recur,batch,ref,note}
 * ========================================================================== */

(function (global) {
  'use strict';

  // ---- 1. CONFIG (fill these in) -------------------------------------------
  const SUPABASE_URL      = 'https://wiyfuxbftbitnbuzencv.supabase.co';
  /* Both apps are served from one host, so they share one localStorage - and each keeps
     its own Supabase session under sb-<project>-auth-token. Anything hunting for "the"
     token has to say WHICH project, or it reads the other app's account (-412). */
  const PROJECT_REF       = 'wiyfuxbftbitnbuzencv';
  const SUPABASE_ANON_KEY = 'sb_publishable_-nl0FU9CplFIPpJ_UBXEJg_awromv5n'; // publishable (public) key
  // Magic-link return: derived from wherever the app is served (live OR test),
  // so the same file works on both without editing.
  const APP_URL = window.location.origin +
                  window.location.pathname.replace(/[^/]*$/, '');

  const ACTIVE_FARM_KEY = 'ai_active_farm';

  let sb = null;
  let catMaps = { code2id: {}, id2code: {}, list: [] };

  /* Did this device lose its session without asking to?
     A paired phone signs in AS the owner, so anything that revokes the account's
     sessions takes this computer with it - and until now nothing noticed. The app
     kept showing the farm, kept saying "Saved to your account", and only admitted
     something was wrong when the farmer tried to add a phone. _hadSession is what
     separates a revoke from an ordinary cold start on a device nobody has signed
     in on yet; _signingOut is what separates it from the farmer's own Sign out. */
  let _authLost = false, _signingOut = false, _hadSession = false;

  function client() {
    if (sb) return sb;
    if (!global.supabase || !global.supabase.createClient) {
      throw new Error('supabase-js not loaded — add the CDN <script> before ai-data.js');
    }
    sb = global.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    /* Every write in this file passes through here, so the edit time cannot be
       forgotten at a call site - the way three separate whitelists once let
       Supplier and Reference sync as NULL. Only .upsert carries an edit time up:
       an .insert has no stored row to be stale against, and a .update patch that
       omits updated_at leaves the trigger to stamp server now().

       All three come back through here as well (-415). The row memory is what decides
       whether a row has been changed since this device last saw it, and a write moves
       the server's copy on: an accepted one is stamped now(), a refused one keeps a
       version this device has never seen. Filled only at load, the memory started
       lying the moment the app wrote anything - and a later save that matched those
       stale values was read as "unchanged", sent with an edit time the server left
       behind long ago, and thrown away with a 200. Proved on the live SA account on
       17 Sep 2026: amount 500 sent, 200 returned, the row still 650. So every write
       asks for the rows it wrote and the memory takes the answer. */
    try{
      var _rawFrom = sb.from.bind(sb);
      sb.from = function(table){
        var qb = _rawFrom(table);
        try{
          ['upsert','update','insert'].forEach(function(verb){
            var raw = qb[verb];
            if(typeof raw !== 'function') return;
            qb[verb] = function(vals, opts){
              _aiWriteNote(table, verb);
              var sent = (verb === 'upsert') ? _srvPrep(table, vals) : vals;
              return _srvWatch(table, verb, sent, raw.call(qb, sent, opts));
            };
          });
          var _rawDel = qb['delete']; if(typeof _rawDel === 'function') qb['delete'] = function(){ _aiWriteNote(table, 'delete'); return _rawDel.apply(qb, arguments); };
        }catch(e){}
        return qb;
      };
    }catch(e){}
    /* Installed once, with the client. supabase-js refreshes the token in the
       background; when the refresh token is refused it clears the session and
       emits here, which is the only moment this device can learn that its login
       is gone. Nothing is torn down - what the farmer has typed stays on the
       device - but the status must stop claiming the server has it. */
    try{
      sb.auth.onAuthStateChange(function(evt, session){
        if(session){ _hadSession = true; _authLost = false; return; }
        if(_hadSession && !_signingOut) _authLost = true;
      });
    }catch(e){}
    return sb;
  }

  /* -529 SA-041: every write this page makes, for the release check (AI.writes() / AI.writesReset()). */
  var _aiWrites=[];
  function _aiWriteNote(table, verb){ try{ _aiWrites.push({t:table, v:verb, at:Date.now()}); if(_aiWrites.length>500) _aiWrites.shift(); }catch(e){} }
  // ---- 2. AUTH (email magic link) ------------------------------------------
  const auth = {
    async sendMagicLink(email) {
      const { error } = await client().auth.signInWithOtp({
        email,
        options: { emailRedirectTo: APP_URL }
      });
      if (error) throw error;
      return true; // user must click the link in their email
    },
    async signIn(email, password) {            // password sign-in — handy for testing (no email)
      const { data, error } = await client().auth.signInWithPassword({ email, password });
      if (error) throw error;
      return data.user;
    },
    /* Self-serve sign-up. Email confirmation is ON in the project, so this returns
       NO session — the farmer must click the link in their inbox first. The caller
       shows the "check your email" screen when needsConfirm is true.
       Supabase deliberately will not tell you an email is already registered
       (account enumeration). The one honest tell: for an existing account it
       returns a user whose identities array is EMPTY. We surface that as `already`
       so the UI can nudge toward signing in — without ever asserting the address
       is taken, which would leak exactly what the API is protecting. */
    async signUp(email, password) {
      const { data, error } = await client().auth.signUp({
        email: email,
        password: password,
        options: { emailRedirectTo: APP_URL }
      });
      if (error) throw error;
      const u = (data && data.user) || null;
      const already = !!(u && Array.isArray(u.identities) && u.identities.length === 0);
      return { user: u, session: (data && data.session) || null,
               needsConfirm: !(data && data.session), already: already };
    },
    /* Forgot password. The email lands the farmer back on APP_URL with a recovery
       session in the URL fragment (implicit flow — so opening the mail on a phone
       while signing up on a laptop still works, which PKCE would not allow).
       Like signUp, this never reveals whether the address is registered. */
    async resetPassword(email) {
      const { error } = await client().auth.resetPasswordForEmail(email, { redirectTo: APP_URL });
      if (error) throw error;
      return true;
    },
    /* Set the new password. Only valid while the recovery session from that link is
       live, which is why the UI must not sign the farmer into the app first. */
    async updatePassword(newPassword) {
      const { data, error } = await client().auth.updateUser({ password: newPassword });
      if (error) throw error;
      return (data && data.user) || null;
    },
    /* Re-send the confirmation email. Supabase rate-limits these server-side, so the
       UI also holds a cooldown — a farmer hammering the button would otherwise just
       collect errors. */
    async resendConfirm(email) {
      const { error } = await client().auth.resend({
        type: 'signup', email: email,
        options: { emailRedirectTo: APP_URL }
      });
      if (error) throw error;
      return true;
    },
    /* Sign THIS device out, not every device on the account.
       Every paired phone signs in as the owner, and Supabase's default scope is
       'global' - so Sign out on the computer revoked the phones' sessions too
       (found 19 Sep 2026 in a production test, from the other direction: the test
       phone's sign-out ended the computer's session). The phone was fixed then;
       this is the computer's half. Pass { scope:'global' } deliberately if a
       "sign out everywhere" is ever offered for a lost or stolen device. */
    async signOut(opts) {
      _signingOut = true;
      _srvForget(); try{ live.stop(); }catch(e){}
      try { await client().auth.signOut({ scope: (opts && opts.scope) || 'local' }); }
      finally { _authLost = false; }
    },
    /* True once this device's session went away on its own. The app asks before it
       claims anything was saved to the account. */
    lost() { return _authLost; },
    async currentUser() {
      const { data } = await client().auth.getUser();
      return data ? data.user : null;
    },
    onAuth(cb) {
      client().auth.onAuthStateChange((evt, session) => cb(session ? session.user : null, evt));
    }
  };

  // ---- 3. FARM CONTEXT -----------------------------------------------------
  const farm = {
    async mine() {
      // farms the signed-in user belongs to (RLS limits this automatically)
      const { data, error } = await selectAll(() => client()
        .from('farms').select('id,name,owner_name,province,farm_ha,farm_type,fy_start_month,lang')
        .order('created_at', { ascending: true }));
      if (error) throw error;
      return data || [];
    },
    async create(name) {
      // SECURITY DEFINER RPC: inserts the farm + adds you as owner atomically
      const { data, error } = await client().rpc('create_farm', { p_name: name });
      if (error) throw error;
      farm.setActive(data);
      return data; // new farm uuid
    },
    setActive(id) { _srvForget(); try { localStorage.setItem(ACTIVE_FARM_KEY, id); } catch (e) {} },
    active() { try { return localStorage.getItem(ACTIVE_FARM_KEY); } catch (e) { return null; } },
    async clearData(farmId) {
      // SECURITY DEFINER RPC: deletes every farm-scoped row for this farm
      // (auto-discovers all public tables with a farm_id column), keeping the
      // farm itself so the user stays signed in with an empty farm.
      const fid = farmId || farm.active();
      if (!fid) return;
      const { error } = await client().rpc('clear_farm_data', { p_farm_id: fid });
      if (error) throw error;
      return true;
    }
  };

  // ---- 4. CATEGORY CACHE + MAPPING -----------------------------------------
  function norm(s){ return (s == null ? '' : String(s)).toLowerCase().replace(/[^a-z0-9]/g,''); }
  function toISO(d){
    if(!d) return null;
    var s = String(d);
    if(/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
    var dt = new Date(s); if (isNaN(dt.getTime())) return null;
    /* toISOString() renders UTC: a display date like "11 Aug 2026" parses at LOCAL
       midnight, so for any timezone ahead of UTC (all of South Africa, UTC+2) it
       became "2026-08-10" — every quick-add landed a day early on the server,
       crossing month ends into the wrong VAT period and financial year. Use the
       local calendar date the farmer actually picked. */
    var p = function(n){ return (n < 10 ? '0' : '') + n; };
    return dt.getFullYear() + '-' + p(dt.getMonth() + 1) + '-' + p(dt.getDate());
  }
  async function loadCats(farmId) {
    // system rows (farm_id null) + this farm's custom rows; RLS handles visibility
    const { data, error } = await selectAll(() => client()
      .from('categories').select('id,kind,code,label,is_system,sort,active')
      .or(`farm_id.is.null,farm_id.eq.${farmId}`)
      .eq('active', true).order('sort', { ascending: true }));
    if (error) throw error;
    catMaps = { code2id: {}, id2code: {}, list: data || [] };
    (data || []).forEach(c => {
      catMaps.code2id[norm(c.code)] = c.id;
      catMaps.code2id[norm(c.label)] = c.id;   // match ignoring case/spaces/&
      catMaps.id2code[c.id] = c.code;
    });
    return data || [];
  }
  const catToId   = code => (code == null ? null : (catMaps.code2id[norm(code)] || null));
  const catToCode = id   => (id   == null ? null : (catMaps.id2code[id]   || null));
  /* THE CATEGORY SPELLING FLIPS ON EVERY ROUND-TRIP, AND THAT IS THE BUG BEHIND A WHOLE
     CLASS OF SILENT MISCALCULATIONS. Three spellings exist for one category: the table's
     `code` ("Seeds&Planting"), the table's `label` (sentence case, "Seeds & planting")
     and the app's display name ("Seeds & Planting"). catToCode returns the CODE, so a
     transaction the farmer just typed carries the display name and matches every literal
     in index.html — and the same row, after one page reload, matches none of them.
     Thirty comparison sites depend on the display spelling (cost-of-sales classification,
     the byCat report lines, the loan-repayment interest split), and they were all quietly
     failing after a hydrate. Single-word categories like Fertiliser matched by luck and
     hid it. Normalise HERE, at the one boundary where server rows become app rows, rather
     than at thirty call sites — that way any comparison written in future works too.
     Rewriting the stored rows instead is what makes the category migration re-run on
     every load. normalizeCat lives in the app script; it is defined by the time any of
     this runs, but guard anyway so a load-order change can never throw. */
  function _appCat(code){
    if (!code) return code;
    try { if (typeof global.normalizeCat === 'function') return global.normalizeCat(code) || code; } catch (e) {}
    return code;
  }
  async function ensureCats() { if (!catMaps.list.length) await loadCats(farm.active()); }

  // ---- 5. SHAPE MAPPING (app txn <-> db row) -------------------------------
  function appToDb(t, farmId) {
    const row = {
      farm_id:        farmId,
      account_id:     t.accountId || null,
      category_id:    catToId(t.cat),
      txn_date:       toISO(t.date) || toISO(new Date()),   // local "today" — the UTC form lost a day before 2am SAST
      type:           t.type,                       // 'income' | 'expense'
      amount:         Number(t.amt),
      description:    t.desc || null,
      payment_method: t.method || null,             // 'Cash' | 'Card' | 'EFT'
      reference:      t.ref || null,
      note:           t.note || null,
      quantity:       (t.qty != null && t.qty !== '') ? Number(t.qty) : null,
      unit:           t.unit || null,
      enterprise:     t.ent || null,
      source:         t.source || null,
      import_batch_id: t.batch || null,       // which import brought this row in
      client_uid:     t.cuid || null          // idempotency key for offline-safe retries
    };
    /* "Keep as is" needs a column that older databases don't have. Sending an unknown
       column makes PostgREST reject the whole write, which would break every save — so
       only include it once we've seen the column exist. */
    if (CAN_CAT_CONFIRM) row.cat_confirmed = !!t._catOk;
    /* What the matcher suggested when the farmer settled this line. Without it, a line
       settled against a suggestion that later proves wrong stays wrong for ever - six
       bank fees on the live farm did exactly that (20 Sep 2026). */
    if (CAN_CAT_OK_CAT) row.cat_ok_cat_id = t._catOkCat || null;
    /* Same rule as cat_confirmed: gate on the probe, or a database that has not had the
       para 12 migration rejects EVERY transaction write, not just this field. */
    if (CAN_TXN_ASSET) row.asset_id = _txAssetUuid(t);
    /* "No, it was tax" — a separate answer from _catOk/cat_confirmed on purpose.
       Settling where a cost is FILED is not the same as settling whether it comes off
       your tax, and conflating them is what let a bulk recategorise silence both. */
    if (CAN_TXN_DEDOK) row.ded_confirmed = !!t._dedOk;
    if (CAN_TXN_CAPOK) row.cap_confirmed = !!t._capOk;
    /* The receipt's STORAGE PATH only — never the image bytes. A base64 receipt that
       has not finished uploading stays on the device (t.receipt.data) and is sent on a
       later save, so a slow or offline upload never blocks the transaction itself. */
    /* Who the money came from / went to. `reference` already had a column and a
       display row — it was only ever the form that failed to read the box. */
    if (CAN_TXN_PARTY) row.counterparty = t.party || null;
    if (CAN_TXN_RECEIPT) {
      var _rc = t.receipt || null;
      row.receipt_path = (_rc && _rc.url && !/^data:/.test(_rc.url)) ? _rc.url : null;
      row.receipt_name = row.receipt_path ? (_rc.name || null) : null;
      row.receipt_kind = row.receipt_path ? (_rc.kind || null) : null;
    }
    return row;
  }
  /* The asset a transaction paid for, as the SERVER's id. The link is stored locally as
     a numeric ST_ASSETS id (matching how loans do it), so it has to be translated on the
     way out — and _assetUuid is honoured too, so a row that came from the server and was
     never re-linked on this device keeps its link instead of quietly losing it. */
  /* Which farm's asset register has actually been fetched this session. Set by
     load.assets; until it matches the active farm, nothing below may treat a missing
     machine as a sold one. */
  let _assetsSeenFor = null;
  function _txAssetUuid(t){
    if (!t) return null;
    const arr = (global.ST_ASSETS && global.ST_ASSETS.assets) || [];
    const seen = !!(_assetsSeenFor && _assetsSeenFor === farm.active());
    /* The register for this farm has arrived and this machine is not in it: it was sold
       or scrapped, and the server has already cleared its own copy of the tie (asset_id
       is ON DELETE SET NULL). Sending the id anyway was refused with 23503 on every later
       edit of the payment - permanently. Nor may the stale local number stand in for it:
       a new machine that took that number would inherit the payment on the server.
       Reproduced on the live UK account 16 Sep 2026 (-413). */
    if (t._assetUuid && seen){
      for (let j = 0; j < arr.length; j++){ if (arr[j] && arr[j]._aiId === t._assetUuid) return t._assetUuid; }
      return null;
    }
    if (t.assetId != null){
      try{
        for (let i = 0; i < arr.length; i++){
          if (String(arr[i].id) === String(t.assetId)) return arr[i]._aiId || null;
        }
      }catch(e){}
    }
    return t._assetUuid || null;      // assets not loaded yet — never downgrade to null
  }
  /* Set by probeCaps() on the first load; false until proven otherwise. */
  let CAN_CAT_CONFIRM  = false;
  let CAN_TXN_ASSET    = false;
  let CAN_TXN_DEDOK    = false;
  let CAN_ASSET_NOPAY  = false;
  let CAN_FARM_CONSENT = false;
  let CAN_TXN_RECEIPT  = false;
  let CAN_ORCH_DOCFILE = false;
  let CAN_TXN_PARTY    = false;
  /* Orchard attachment references, the rest of a compliance check, block markets, the
     planning "leave it out of the forecast" answer and picking pay-run detail. Each had
     no column, so each was written locally and dropped on sync. Gated like every other
     late-added column: a database without the migration keeps working, minus the field. */
  let CAN_ORCH_ATT     = false;
  let CAN_ORCH_CHKMETA = false;
  let CAN_ORCH_MARKETS = false;
  let CAN_PLANEVT_FC   = false;
  let CAN_PAYRUN_META  = false;
  /* Asset disposals. Gated like every other late-added column: a database without the
     migration keeps working, and the disposal stays on the device instead of throwing. */
  /* Farm settings that were saved to localStorage and sent nowhere: the confirmed bank
     balance, the season start month, the budget target, and the four nested blobs
     (lender-pack inputs, crop prices, farmer-added crop types, forward selling). Probed
     on bank_balance; without the migration they stay on the device as before. */
  let CAN_FARM_SETTINGS = false;
  let CAN_FARM_RAIN     = false;
  let CAN_FARM_RAIN_NK  = false;   // farms.rain_not_kept (rainfall_not_kept.sql)
  let CAN_FARM_RAIN_RULE= false;   // farms.rain_plant_mm/_days + rain_fill_sat (rainfall_farm_settings.sql)
  let CAN_FARM_RAIN_DRV = false;   // farms.rain_derived (rain_derived_migration.sql)
  let CAN_FARM_STOCK    = false;   // farms.stock_counts (stock_counts_migration.sql)
  let CAN_FARM_BANK_AT  = false;   // farms.bank_balance_at (bank_balance_at_migration.sql)
  let CAN_FARM_VAT_CAT  = false;   // farms.vat_category (vat_category_migration.sql)
  let CAN_FARM_VAT_EFP  = false;   // farms.vat_efiling_pay (vat_efiling_pay_migration.sql, -477 D6)
  let CAN_FARM_OWNER_TAX = false;  // farms.owner_dob + owner_med_aid (owner_tax_migration.sql, -525 SA-008)
  let CAN_FARM_VAT_PARTA = false;  // farms.vat_parta (vat_parta_migration.sql, -524 SA-002): endorsed for zero-rated farm inputs
  let CAN_FARM_PARTNERS = false;   // farms.partners (farms_partners_migration.sql)
  let _bankSeen = null;            // the balance the server last gave us
  /* Filing rules. Without the table they stay on the device, which is how the UK build
     shipped them — defensible there because that project is not provisioned, and not
     here, where a farmer moves between a laptop and a tablet. */
  let CAN_CAT_RULES     = false;
  let CAN_REMINDERS     = false;   // push_devices: is this phone still being reminded?
  let CAN_LOOKS         = false;   // transaction_looks: the computer's stored "needs a look" answer
  let CAN_CAT_OK_CAT    = false;   // transactions.cat_ok_cat_id: what "keep as is" was told
  let CAN_FUEL_METER    = false;
  let CAN_FUEL_SRC      = false;
  /* Payslips that stay what was paid (payslips_migration.sql, signed off 19 Sep 2026).
     Without it the desktop works payslips out as it always has, and nothing is kept. */
  let CAN_PAYSLIPS      = false;   // payslips + payslip_sends
  let CAN_WORKER_PHONE  = false;   // workers.phone / payslip_whatsapp_ok / _on / payslip_lang
  let CAN_WKR_ETI     = false;   /* workers.eti_excluded - sa-workers-eti.sql (SA -446) */
  let CAN_WKR_MED     = false;   /* workers.med_aid_people + sole_employer - sa-workers-paye-fields.sql (SA -447) */
  let CAN_BUDGET_CATTGT = false; /* farms.budget_cat_targets - sa-batch5-step1.sql (SA -449) */
  let CAN_PROV_PAID   = false;   /* farms.prov_paid - sa-batch5-step1.sql (SA -449) */
  let CAN_BUDGET_LOCK = false;   /* farms.budget_locked - sa-batch5-step3.sql (SA -451): the bank copy lock */
  let CAN_BUDGET_CELLS = false;  /* budget_cells - 02-database/sa-budget-grid.sql (SA -491): the Spreadsheet's cells */
  let CAN_BUDGET_SCEN  = false;  /* budget_scenarios - the same file: one live budget a year */
  let CAN_BUDGET_YP    = false;  /* budget_scenarios.yp - 02-database/sa-budget-grid-b.sql (SA -492): Yield x price per budget */
  let CAN_BUDGET_FC    = false;  /* budget_scenarios.kind/history + budget_cells.src - 02-database/sa-b8e-forecast.sql (SA -493) */
  /* -495 (B10, 02-database/sa-b10-bmb.sql): Planning's own fields and Build my budget's answers. Each its own jsonb column,
     each its own flag: an absent column keeps today's behaviour (the field stays on this device, as before). */
  let CAN_HERD_PLAN     = false;  /* herds.plan: the herd's Planning fields (p*, wool and milk pay timing) and its answers */
  let CAN_PLANCROP_PLAN = false;  /* plan_crops.plan: payWhen / paySplit / sellMonth / poolPay / canePay / c2 and the answers */
  let CAN_ORCH_PAY      = false;  /* orchard_blocks.pay: the block's pool, pay weeks, pick slots and planner fields (NOT .plan: a boolean) */
  let CAN_LOAN_START    = false;  /* loans.start_ym (loan_start_migration.sql, -526 SA-022): the month a loan started, kept */
  let CAN_COOP_TERMS    = false;  /* coop_accounts.terms: production-credit draw and settle months */
  let CAN_FARM_BMB      = false;  /* farms.bmb_flags: the farm's answers, dismissals and builds (every device) */
  let CAN_FARM_ONB      = false;  /* -514 farms.onboarding: the onboarding record (version stamp, what you farm, checklist progress) */
  let CAN_TAX_PAID    = false;   /* farms.tax_paid - sa-tax-paid.sql (SA -457): SARS payments marked paid on the Tax home */
  let CAN_TAX_PLAN    = false;
  let CAN_HOME_MONEY  = false;   /* farms.home_money - sa-home-money.sql (SA -469): Home's profit, for the phone */   /* farms.tax_plan - sa-tax-plan.sql (SA -463): the Tax home's figures, for the phone */
  let CAN_DEVICES       = false;   // farm_devices: "whose phone is this?"
  let CAN_ORCH_PARTS    = false;   // orchard_sprays: rate/batch/operator_cert/weather
  let CAN_ORCH_PARTS2   = false;   // -487 SF-14: orchard_sprays.water_l_ha + equipment + active_ingredient (b6b_columns_sa.sql)
  let CAN_ASSET_TAXFACTS = false;   // -488: assets.tax_facts (jsonb) - the facts a building or solar plant's tax rule turns on
  let CAN_HARV_PAY      = false;   // -487: orchard_harvest.payment (jsonb) - a pick's payment and the bank line it is matched to
  let CAN_INPUT_WEATHER = false;   // crop_inputs.weather
  /* Correcting and removing a spray or input (spray_corrections.sql, signed off 23 Sep).
     One flag a table: the script alters each table in its own statement, so a half-run
     script must not read as finished. Until it has run the app REFUSES to remove - a
     removal the server cannot store would come straight back on the next load. */
  let CAN_ORCH_FIX      = false;   // orchard_sprays: removed_at/removed_reason/removed_by/changes
  let CAN_INPUT_FIX     = false;   // crop_inputs:    the same four
  let CAN_HARV_FIX      = false;   // orchard_harvest:      the same four (-467, pick_treatment_corrections.sql)
  let CAN_TREAT_FIX     = false;   // livestock_treatments: the same four
  let CAN_ASSET_DISPOSAL = false;
  /* -485 pilot follow-up (pilot_followup_columns_sa.sql, run 30 Sep 2026). Each is gated like
     every other late column: with the flag false the field stays on this device, as before. */
  let CAN_WKR_END       = false;   // workers.end_date: the leaving date (last-month part pay)
  let CAN_PE_PARTDAYS   = false;   // payroll_entries.part_days: a changed part-month day count
  let CAN_ORCH_SPACING  = false;   // orchard_blocks.spacing: row x tree, e.g. "4 m × 2 m"
  let CAN_FARM_ALERTS   = false;   // farms.price_alerts: Market price alerts on every device
  let CAN_WKS_EXTRA     = false;   // worker_settings.contract_extra: the contract builder's switches (JSON)
  let CAN_FARM_MKT      = false;   // farms.marketing_optin + marketing_optin_at: the news-and-offers opt-in
  let CAN_FARM_UIFREF   = false;   // farms.uif_ref: the employer's UIF reference, printed on payslips
  let CAN_INPUT_PARTS   = false;   // crop_inputs.water_l_ha + equipment + active_ingredient
  /* "It's a running cost, stop asking." Its own column rather than reusing cat_confirmed:
     that answer is about the CATEGORY being right, this one is about the cost not being
     capital, and a farmer can mean one without the other. */
  let CAN_TXN_CAPOK      = false;
  /* ---- what this database actually has, asked once ------------------------
     Every late-added column is gated on a CAN_* flag, and every flag used to cost
     its own round trip - 34 of them, in series, on EVERY financeCore load, which
     the transaction outbox triggers again after a flush. Two things were wrong
     with that beyond the latency:

       1. `catch(e){ return false; }` treated a dropped connection, a timeout or a
          401 as "the column is not there". A farmer on a rural link could lose a
          single probe and have CAN_UPDATED_AT flipped off for the session - which
          silently disables _srvStamp, _srvPrep and _srvWatch on all 43 tables,
          i.e. the whole row-memory scheme and the -415 read-back with it.
       2. Nothing was remembered, so a later flaky run could DOWNGRADE an answer
          this device had already learned was true.

     Now: definitive answers are cached for the session and never re-asked, so a
     known column can never be un-learned; a probe that could not reach the server
     is not an answer and is not stored. app_columns() answers the whole set in one
     round trip where it exists, and where it does not the probes still run - in
     parallel rather than in series - so this works on a database that has never had
     the migration. See 02-database/app_columns_migration.sql. */
  var _colCache = Object.create(null);          // "table.column" -> true | false
  var _colRpcDead = false;                      // the function is not on this project

  /* A single column, probed the old way. Returns null for "could not ask", which is
     NOT an answer: only 42703 / PGRST204 mean the column is really absent. NOT
     select=count - PostgREST treats count as an aggregate and returns 200 whether or
     not the column exists, so it would report every column as present. */
  async function _probeCol(table, col){
    try{
      const r = await client().from(table).select(col).limit(1);
      if(!r.error) return true;
      const code = String((r.error && r.error.code) || '');
      const msg  = String((r.error && r.error.message) || '');
      if(code === '42703' || code === 'PGRST204' || code === 'PGRST205') return false;   /* -495: PGRST205 too */
      if(/does not exist|Could not find the/i.test(msg) && /column/i.test(msg)) return false;
      return null;
    }catch(e){ return null; }
  }

  /* Fill the cache for every pair we do not already know. */
  async function _learnCols(pairs){
    const want = pairs.filter(function(p){ return !((p[0] + '.' + p[1]) in _colCache); });
    if(!want.length) return;

    if(!_colRpcDead){
      const tables = [];
      want.forEach(function(p){ if(tables.indexOf(p[0]) < 0) tables.push(p[0]); });
      let rows = null;
      try{
        const r = await client().rpc('app_columns', { p_tables: tables });
        if(!r.error && Array.isArray(r.data)) rows = r.data;
        else if(r.error) _colRpcDead = true;   // not migrated: stop asking this session
      }catch(e){ _colRpcDead = true; }
      if(rows){
        const seen = Object.create(null);
        rows.forEach(function(row){ seen[String(row.t) + '.' + String(row.c)] = true; });
        /* The function answered for these tables, so a pair it did not name is
           genuinely absent - a definitive No, safe to remember. */
        want.forEach(function(p){ _colCache[p[0] + '.' + p[1]] = !!seen[p[0] + '.' + p[1]]; });
        return;
      }
    }

    /* Fallback: ask per column, all at once rather than one after another. */
    const answers = await Promise.all(want.map(function(p){ return _probeCol(p[0], p[1]); }));
    want.forEach(function(p, i){
      if(answers[i] !== null) _colCache[p[0] + '.' + p[1]] = answers[i];
    });
  }

  /* Every column any CAN_* flag depends on. */
  var CAP_COLS = [
    ['transactions','cat_confirmed'], ['transactions','asset_id'], ['transactions','ded_confirmed'],
    ['transactions','receipt_path'], ['transactions','counterparty'], ['transactions','cap_confirmed'],
    ['transactions','cat_ok_cat_id'], ['transactions','updated_at'],
    ['assets','no_payment'], ['assets','disposal_date'],
    ['farms','consent_version'], ['farms','bank_balance'], ['farms','rain_lat'],
    ['farms','rain_not_kept'], ['farms','rain_plant_days'], ['farms','rain_fill_sat'],
    ['farms','rain_derived'], ['farms','stock_counts'], ['farms','bank_balance_at'],
    ['farms','vat_category'], ['farms','vat_efiling_pay'], ['farms','vat_parta'], ['farms','owner_dob'], ['farms','owner_med_aid'], ['farms','partners'],
    ['orchard_block_docs','path'], ['orchard_harvest','att'],
    ['orchard_compliance_checks','check_iso'], ['orchard_blocks','markets'],
    ['plan_events','in_forecast'], ['pay_runs','source'],
    ['category_rules','match_text'], ['transaction_looks','look_v'],
    ['push_devices','last_ok_at'], ['fuel_issues','hour_meter'], ['fuel_issues','src'],
    ['orchard_sprays','rate'], ['crop_inputs','weather'], ['orchard_sprays','removed_at'], ['crop_inputs','removed_at'],
    ['orchard_harvest','removed_at'], ['livestock_treatments','removed_at'],
    ['payslips','snap'], ['payslip_sends','outcome'],
    ['workers','payslip_whatsapp_ok'], ['farm_devices','kind'], ['workers','eti_excluded'], ['workers','med_aid_people'], ['farms','budget_cat_targets'], ['farms','prov_paid'], ['farms','budget_locked'], ['farms','tax_paid'], ['farms','tax_plan'], ['farms','home_money'],
    ['workers','end_date'], ['payroll_entries','part_days'], ['orchard_blocks','spacing'], ['farms','price_alerts'],
    ['worker_settings','contract_extra'], ['farms','marketing_optin'], ['farms','marketing_optin_at'], ['farms','uif_ref'],
    ['crop_inputs','water_l_ha'], ['crop_inputs','equipment'], ['crop_inputs','active_ingredient'],
    ['orchard_sprays','water_l_ha'], ['orchard_sprays','equipment'], ['orchard_sprays','active_ingredient'], ['orchard_harvest','payment'],
    ['assets','tax_facts'],
    ['budget_cells','ent_code'], ['budget_scenarios','is_live'],   /* -491 (sa-budget-grid.sql) */
    ['budget_scenarios','yp'],   /* -492 (sa-budget-grid-b.sql) */
    ['budget_scenarios','kind'], ['budget_cells','src'],   /* -493 (sa-b8e-forecast.sql) */
    ['herds','plan'], ['plan_crops','plan'], ['orchard_blocks','pay'], ['coop_accounts','terms'], ['loans','start_ym'], ['farms','bmb_flags'],   /* -495 (sa-b10-bmb.sql) */
    ['farms','onboarding']   /* -514 (OWNER-SQL.sql): the onboarding record - version stamp, what you farm, the checklist */
  ];

  async function probeCaps(farmId){
    if (!farmId) return;
    await _learnCols(CAP_COLS);
    _applyCaps();
  }
  /* -539: a column that has come back in a row exists, whatever the question above answered. A signal that dropped on that one
     question left its flag off for the session, and the next save of the Spreadsheet then deleted the whole forecast on the server. */
  function _capsFromRows(table, rows){
    var r=(rows||[])[0], n=0; if(!r || typeof r!=='object') return;
    CAP_COLS.forEach(function(p){ var k=p[0]+'.'+p[1]; if(p[0]===table && _colCache[k]!==true && (p[1] in r)){ _colCache[k]=true; n++; } });
    if(n) _applyCaps();
  }
  function _applyCaps(){
    /* Only a cached TRUE turns a flag on. An unanswered probe leaves the flag as it
       was, so a bad moment on the line cannot switch the row-memory scheme off. */
    const has = function(t, c){ return _colCache[t + '.' + c] === true; };
    const keep = function(cur, t, c){
      const k = t + '.' + c;
      return (k in _colCache) ? _colCache[k] === true : cur;
    };
    CAN_CAT_CONFIRM = keep(CAN_CAT_CONFIRM, 'transactions', 'cat_confirmed');
    CAN_TXN_ASSET   = keep(CAN_TXN_ASSET,   'transactions', 'asset_id');
    CAN_TXN_DEDOK   = keep(CAN_TXN_DEDOK,   'transactions', 'ded_confirmed');
    CAN_ASSET_NOPAY = keep(CAN_ASSET_NOPAY, 'assets',       'no_payment');
    CAN_FARM_CONSENT= keep(CAN_FARM_CONSENT,'farms',        'consent_version');
    CAN_TXN_RECEIPT = keep(CAN_TXN_RECEIPT, 'transactions', 'receipt_path');
    CAN_ORCH_DOCFILE= keep(CAN_ORCH_DOCFILE,'orchard_block_docs','path');
    CAN_TXN_PARTY   = keep(CAN_TXN_PARTY,   'transactions','counterparty');
    CAN_ORCH_ATT    = keep(CAN_ORCH_ATT,    'orchard_harvest','att');
    CAN_ORCH_CHKMETA= keep(CAN_ORCH_CHKMETA,'orchard_compliance_checks','check_iso');
    CAN_ORCH_MARKETS= keep(CAN_ORCH_MARKETS,'orchard_blocks','markets');
    CAN_PLANEVT_FC  = keep(CAN_PLANEVT_FC,  'plan_events','in_forecast');
    CAN_PAYRUN_META = keep(CAN_PAYRUN_META, 'pay_runs','source');
    CAN_ASSET_DISPOSAL = keep(CAN_ASSET_DISPOSAL,'assets','disposal_date');
    CAN_TXN_CAPOK      = keep(CAN_TXN_CAPOK,     'transactions','cap_confirmed');
    CAN_FARM_SETTINGS  = keep(CAN_FARM_SETTINGS, 'farms','bank_balance');
    CAN_FARM_RAIN      = keep(CAN_FARM_RAIN,     'farms','rain_lat');
    CAN_FARM_RAIN_NK   = keep(CAN_FARM_RAIN_NK,  'farms','rain_not_kept');
    if(('farms.rain_plant_days' in _colCache) && ('farms.rain_fill_sat' in _colCache))
      CAN_FARM_RAIN_RULE = has('farms','rain_plant_days') && has('farms','rain_fill_sat');
    CAN_FARM_RAIN_DRV  = keep(CAN_FARM_RAIN_DRV, 'farms','rain_derived');
    CAN_FARM_STOCK     = keep(CAN_FARM_STOCK,    'farms','stock_counts');
    CAN_FARM_BANK_AT   = keep(CAN_FARM_BANK_AT,  'farms','bank_balance_at');
    CAN_FARM_VAT_CAT   = keep(CAN_FARM_VAT_CAT,  'farms','vat_category');
    CAN_FARM_VAT_EFP   = keep(CAN_FARM_VAT_EFP,  'farms','vat_efiling_pay');
    CAN_FARM_VAT_PARTA = keep(CAN_FARM_VAT_PARTA,'farms','vat_parta');
    CAN_FARM_OWNER_TAX = keep(keep(CAN_FARM_OWNER_TAX,'farms','owner_dob'),'farms','owner_med_aid');   /* -525 */   /* -524 */
    CAN_FARM_PARTNERS  = keep(CAN_FARM_PARTNERS, 'farms','partners');
    CAN_CAT_RULES      = keep(CAN_CAT_RULES,     'category_rules','match_text');
    CAN_LOOKS          = keep(CAN_LOOKS,         'transaction_looks','look_v');
    CAN_REMINDERS      = keep(CAN_REMINDERS,     'push_devices','last_ok_at');
    CAN_CAT_OK_CAT     = keep(CAN_CAT_OK_CAT,    'transactions','cat_ok_cat_id');
    /* The whole row-memory scheme rides on this one column. A project that has not
       run agriinsights-13-relational-sync.sql keeps today's behaviour rather than
       having every write rejected for an unknown column - and, now, a project that
       HAS run it cannot lose the answer to a dropped packet. */
    CAN_UPDATED_AT     = keep(CAN_UPDATED_AT,    'transactions','updated_at');
    /* The SARS diesel logbook fields the phone captures at the pump. Gated the same
       way: an un-migrated project must keep saving fuel, not lose every issue. */
    CAN_FUEL_METER     = keep(CAN_FUEL_METER,    'fuel_issues','hour_meter');
    CAN_FUEL_SRC       = keep(CAN_FUEL_SRC,      'fuel_issues','src');
    if(('payslips.snap' in _colCache) && ('payslip_sends.outcome' in _colCache))
      CAN_PAYSLIPS     = has('payslips','snap') && has('payslip_sends','outcome');
    CAN_WORKER_PHONE   = keep(CAN_WORKER_PHONE,  'workers','payslip_whatsapp_ok');
    CAN_WKR_ETI        = keep(CAN_WKR_ETI,       'workers','eti_excluded');
    CAN_WKR_MED        = keep(CAN_WKR_MED,       'workers','med_aid_people');
    CAN_BUDGET_CATTGT  = keep(CAN_BUDGET_CATTGT, 'farms','budget_cat_targets');
    CAN_PROV_PAID      = keep(CAN_PROV_PAID,     'farms','prov_paid');
    CAN_BUDGET_LOCK    = keep(CAN_BUDGET_LOCK,   'farms','budget_locked');
    CAN_BUDGET_CELLS   = keep(CAN_BUDGET_CELLS,  'budget_cells','ent_code');      /* -491 */
    CAN_BUDGET_SCEN    = keep(CAN_BUDGET_SCEN,   'budget_scenarios','is_live');   /* -491 */
    CAN_BUDGET_YP      = keep(CAN_BUDGET_YP,     'budget_scenarios','yp');        /* -492 */
    CAN_BUDGET_FC      = keep(CAN_BUDGET_FC,     'budget_scenarios','kind') && keep(CAN_BUDGET_FC, 'budget_cells','src');   /* -493: both or neither */
    CAN_TAX_PAID       = keep(CAN_TAX_PAID,      'farms','tax_paid');
    CAN_TAX_PLAN       = keep(CAN_TAX_PLAN,      'farms','tax_plan');
    CAN_HOME_MONEY     = keep(CAN_HOME_MONEY,    'farms','home_money');
    CAN_HERD_PLAN      = keep(CAN_HERD_PLAN,     'herds','plan');            /* -495 */
    CAN_PLANCROP_PLAN  = keep(CAN_PLANCROP_PLAN, 'plan_crops','plan');       /* -495 */
    CAN_ORCH_PAY       = keep(CAN_ORCH_PAY,      'orchard_blocks','pay');    /* -495 */
    CAN_COOP_TERMS     = keep(CAN_COOP_TERMS,    'coop_accounts','terms');
    CAN_LOAN_START     = keep(CAN_LOAN_START,    'loans','start_ym');   /* -526 */   /* -495 */
    CAN_FARM_BMB       = keep(CAN_FARM_BMB,      'farms','bmb_flags');       /* -495 */
    CAN_FARM_ONB       = keep(CAN_FARM_ONB,      'farms','onboarding');      /* -514 */
    CAN_DEVICES        = keep(CAN_DEVICES,       'farm_devices','kind');
    /* The particulars a spray register prints. An un-migrated project still saves
       the spray - it just cannot carry rate, batch, certificate or the weather at
       application until 02-database/orchard_spray_particulars.sql has run. rate is
       the sentinel: the four arrive together. */
    CAN_ORCH_PARTS     = keep(CAN_ORCH_PARTS,    'orchard_sprays','rate');
    CAN_INPUT_WEATHER  = keep(CAN_INPUT_WEATHER, 'crop_inputs','weather');
    CAN_ORCH_FIX       = keep(CAN_ORCH_FIX,      'orchard_sprays','removed_at');
    CAN_INPUT_FIX      = keep(CAN_INPUT_FIX,     'crop_inputs','removed_at');
    CAN_HARV_FIX       = keep(CAN_HARV_FIX,      'orchard_harvest','removed_at');
    CAN_TREAT_FIX      = keep(CAN_TREAT_FIX,     'livestock_treatments','removed_at');
    /* -485: the pilot follow-up columns. Two-column fields turn on only when BOTH are known. */
    CAN_WKR_END        = keep(CAN_WKR_END,       'workers','end_date');
    CAN_PE_PARTDAYS    = keep(CAN_PE_PARTDAYS,   'payroll_entries','part_days');
    CAN_ORCH_SPACING   = keep(CAN_ORCH_SPACING,  'orchard_blocks','spacing');
    CAN_FARM_ALERTS    = keep(CAN_FARM_ALERTS,   'farms','price_alerts');
    CAN_WKS_EXTRA      = keep(CAN_WKS_EXTRA,     'worker_settings','contract_extra');
    if(('farms.marketing_optin' in _colCache) && ('farms.marketing_optin_at' in _colCache))
      CAN_FARM_MKT     = has('farms','marketing_optin') && has('farms','marketing_optin_at');
    CAN_FARM_UIFREF    = keep(CAN_FARM_UIFREF,   'farms','uif_ref');
    if(('crop_inputs.water_l_ha' in _colCache) && ('crop_inputs.equipment' in _colCache) && ('crop_inputs.active_ingredient' in _colCache))
      CAN_INPUT_PARTS  = has('crop_inputs','water_l_ha') && has('crop_inputs','equipment') && has('crop_inputs','active_ingredient');
    /* -487: the orchard spray particulars (three together) and a pick's payment link. */
    if(('orchard_sprays.water_l_ha' in _colCache) && ('orchard_sprays.equipment' in _colCache) && ('orchard_sprays.active_ingredient' in _colCache))
      CAN_ORCH_PARTS2  = has('orchard_sprays','water_l_ha') && has('orchard_sprays','equipment') && has('orchard_sprays','active_ingredient');
    CAN_HARV_PAY       = keep(CAN_HARV_PAY,      'orchard_harvest','payment');
    CAN_ASSET_TAXFACTS = keep(CAN_ASSET_TAXFACTS, 'assets','tax_facts');
  }
  /* A harness needs to drive a second load and a bad line; the app never calls these. */
  probeCaps.reset = function(){ _colCache = Object.create(null); _colRpcDead = false; };
  probeCaps.seen  = function(){ return _colCache; };
  /* -485: a value that lived only on this device moves to its new column ONCE per farm, on the
     first load after the column exists. Remembered on this device, so a value cleared on another
     device later is never brought back from here. What moved is left in window.__AI_MIG485 for the
     app to send after the load (the load itself never writes). */
  function _migOnce(what){
    var fid = farm.active(); if(!fid) return false;
    var k = 'ai_mig485_' + what + '_' + fid;
    try{ if(localStorage.getItem(k)) return false; localStorage.setItem(k, new Date().toISOString()); }catch(e){ return false; }
    return true;
  }
  function _migNote(what, n){ try{ var m = global.__AI_MIG485 = global.__AI_MIG485 || {}; m[what] = (m[what] || 0) + n; }catch(e){} }
  /* -495 (B10 item 7, the persistence fix - the class): Planning's own fields on a herd, a plan line, an orchard block and a
     co-op account. Until -495 obToDb / herdToDb / planCropToDb / coopToDb dropped every one of them and the hydrate replaced the
     lists, so a reload or a second device lost the farmer's pay timing (and the herd planner, the block planner). Each now rides
     in ONE jsonb column. With the column: the server's copy is the truth, except that on the FIRST load after the release each
     device carries onto the server copy any field the server does not have yet (_bmbCarry, once per device and farm - so no
     duplicate and nothing overwritten: idempotent), and the app saves that area once (global.__AI_BMB_PUSH, sent by ai-auth).
     Without the column: exactly as before, and the hydrate keeps this device's fields (ai-auth _bmbKeepLocal). */
  var _BMB_HERD_KEYS  = ['woolShape', 'milkPay'];
  var _BMB_CROP_KEYS  = ['payWhen', 'paySplit', 'sellMonth', 'poolPay', 'canePay', 'c2'];
  var _BMB_BLOCK_KEYS = ['planPool', 'planPayWeeks', 'planPickStart', 'planPickEnd', 'planCost', 'planMatureTons', 'altBearing', 'altPhase', 'juicePct', 'channel', 'payBmb'];
  var _BMB_COOP_KEYS  = ['terms'];
  function _bmbJ(v){ if(typeof v === 'string'){ try{ v = JSON.parse(v); }catch(e){ return null; } } return (v && typeof v === 'object') ? v : null; }
  function _bmbCl(v){ return (v == null || typeof v !== 'object') ? v : JSON.parse(JSON.stringify(v)); }
  function _herdPlanOut(h){ var o = { p: {} }; if(!h) return null;
    Object.keys(h).forEach(function(k){ if(/^p[A-Z]/.test(k) && h[k] !== undefined) o.p[k] = _bmbCl(h[k]); });
    _BMB_HERD_KEYS.forEach(function(k){ if(h[k] != null) o[k] = _bmbCl(h[k]); });
    if(h.plan && typeof h.plan === 'object'){ ['bmb', 'bmbNext'].forEach(function(k){ if(h.plan[k]) o[k] = _bmbCl(h.plan[k]); }); }
    return (Object.keys(o.p).length || Object.keys(o).length > 1) ? o : null; }   /* nothing to keep: null (an unchanged row stays unchanged for the row memory) */
  function _herdPlanIn(h, v){ v = _bmbJ(v); if(!v) return h;
    if(v.p && typeof v.p === 'object') Object.keys(v.p).forEach(function(k){ if(/^p[A-Z]/.test(k)) h[k] = v.p[k]; });
    _BMB_HERD_KEYS.forEach(function(k){ if(v[k] != null) h[k] = v[k]; });
    if(v.bmb || v.bmbNext){ h.plan = {}; if(v.bmb) h.plan.bmb = v.bmb; if(v.bmbNext) h.plan.bmbNext = v.bmbNext; }
    return h; }
  function _cropPlanOut(c){ var o = {}; if(!c) return null;
    _BMB_CROP_KEYS.forEach(function(k){ if(c[k] != null && c[k] !== '') o[k] = _bmbCl(c[k]); });
    if(c.plan && typeof c.plan === 'object'){ ['bmb', 'bmbNext'].forEach(function(k){ if(c.plan[k]) o[k] = _bmbCl(c.plan[k]); }); }
    return Object.keys(o).length ? o : null; }
  function _cropPlanIn(c, v){ v = _bmbJ(v); if(!v) return c;
    _BMB_CROP_KEYS.forEach(function(k){ if(v[k] != null) c[k] = v[k]; });
    if(v.bmb || v.bmbNext){ c.plan = {}; if(v.bmb) c.plan.bmb = v.bmb; if(v.bmbNext) c.plan.bmbNext = v.bmbNext; }
    return c; }
  /* the block's planner fields. The pick slots keep their rule (0-11 INSIDE the plan window, -485 L22968): stored as they are. */
  function _blockPayOut(b){ var o = {}; if(!b) return null; var M = { planPool: 'pool', planPayWeeks: 'payWeeks', planPickStart: 'pickStart', planPickEnd: 'pickEnd', payBmb: 'bmb' };
    _BMB_BLOCK_KEYS.forEach(function(k){ if(b[k] != null && b[k] !== '') o[M[k] || k] = _bmbCl(b[k]); }); return Object.keys(o).length ? o : null; }
  function _blockPayIn(b, v){ v = _bmbJ(v); if(!v) return b; var M = { pool: 'planPool', payWeeks: 'planPayWeeks', pickStart: 'planPickStart', pickEnd: 'planPickEnd', bmb: 'payBmb' };
    Object.keys(v).forEach(function(k){ var app = M[k] || k; if(_BMB_BLOCK_KEYS.indexOf(app) >= 0 && v[k] != null) b[app] = v[k]; }); return b; }
  /* the one-time carry: a field this device holds and the server copy does not get onto the server copy (never over one it has) */
  function _bmbCarry(srv, loc, keyOf, keys){ var n = 0, byK = Object.create(null); (loc || []).forEach(function(x){ if(x) byK[keyOf(x)] = x; });
    (srv || []).forEach(function(x){ var l = x && byK[keyOf(x)]; if(!l) return;
      Object.keys(l).forEach(function(k){ var want = (keys === 'herd') ? (/^p[A-Z]/.test(k) || k === 'plan' || _BMB_HERD_KEYS.indexOf(k) >= 0) : (keys.indexOf(k) >= 0);
        if(!want || l[k] == null || x[k] != null) return; x[k] = _bmbCl(l[k]); n++; }); });
    return n; }
  function _bmbPushNote(area, n){ if(!n) return; try{ var m = global.__AI_BMB_PUSH = global.__AI_BMB_PUSH || {}; m[area] = (m[area] || 0) + n; }catch(e){} }
  function _plKey(c){ return (c.linkId ? 'L' + c.linkId : '') + '|' + (c.crop || '') + '|' + (c.field || '') + '|' + (c.plant || ''); }
  /* ================== ROW MEMORY - two-device safety (Phase 0) ==================
     What this device actually LOADED from the server, per table.

     The desktop saves a module by upserting its whole in-memory state and then
     deleting "everything for this farm that I am not currently holding". That is
     safe on one device and destructive on two: a row the phone wrote after this
     tab loaded was never in this tab's hands, so the prune removes it and the
     farmer never learns it existed.

     This registry is the memory that makes the difference. Three jobs:

       1. updated_at. A row we have NOT changed is written back carrying the edit
          time we hold, so guard_updated_at (02-database/agriinsights-13-relational-
          sync.sql) keeps the newer stored row instead of letting our stale copy
          overwrite it. A row we HAVE changed carries no updated_at at all, so the
          trigger stamps server now() and the farmer's own edit always lands.
          This device's clock is never written into the database - only a timestamp
          the server itself produced - so a wrong clock can neither reject a real
          edit nor park a row in the future.

       2. Prune. A delete may only name rows THIS device loaded. Anything that
          arrived afterwards was never ours to remove.

       3. Reconciliation. Herd head counts can be told apart from what the moves
          ledger actually says - see load.livestock.
     =========================================================================== */
  let CAN_UPDATED_AT = false;
  var _SRV = Object.create(null);

  /* What identifies a row inside its own table. Anything not listed is keyed on
     local_id - the app's own id, and the conflict target for most upserts. */
  var _SRV_KEY = {
    transactions:             ['client_uid'],
    herd_classes:             ['herd_local_id','class_key'],
    livestock_benchmarks:     ['bench_key'],
    orchard_pricing:          ['block_local_id'],
    orchard_compliance_items: ['item_key'],
    crop_compliance_areas:    ['area_key'],
    payroll_entries:          ['period_label','worker_local_id'],
    budget_months:            ['period_year','period_month','side'],
    budget_cells:             ['scenario_local_id','period_year','period_month','side','category','ent_code']   /* -491 */
  };
  function _srvKey(table,row){
    if(!row || typeof row!=='object') return null;
    var f=_SRV_KEY[table]||['local_id'], out=[], i, v;
    for(i=0;i<f.length;i++){
      v=row[f[i]];
      if(v===undefined||v===null||v==='') return null;   // no identity - cannot be tracked
      out.push(String(v));
    }
    return out.join('\u0001');
  }

  /* Called from load.* with rows exactly as the server returned them. Replaces the
     table's memory outright: a fresh load is fresh truth. */
  function _srvNote(table,rows){
    _capsFromRows(table, rows);   /* -539 */
    var t={ rows:Object.create(null), ids:[], maxUa:null, loaded:true, raw:(rows||[]).map(function(r){ return _rawRow(table,r); }) };   // loaded: a real load filled this (-448)
    (rows||[]).forEach(function(r){
      if(!r || typeof r!=='object') return;
      var k=_srvKey(table,r); if(k!=null) t.rows[k]=_srvKeep(r);
      /* Newest edit time the server gave us, used as the prune boundary. One row
         without it and the boundary is abandoned: a NULL would slip past an
         lte() filter and survive every replace, quietly doubling up. */
      if(t.maxUa !== false){
        if(!r.updated_at) t.maxUa = false;
        else if(!t.maxUa || r.updated_at > t.maxUa) t.maxUa = r.updated_at;
      }
      /* The server primary key, kept even for rows with no identity of their own:
         the replace-all children (compliance logs, docs, checks, readings) are
         positional, and their id is the only handle a scoped delete has. */
      if(r.id!=null) t.ids.push(r.id);
    });
    /* -539: read, but not on the screen yet: held aside until hydrate says it was laid (_settleLoad), so a save made meanwhile, a second
       read or a refresh that breaks off still compares with what the screen came from. */
    if(_AREA_OF[table] && _SRV[table] && _SRV[table].loaded) _SRV_NEW[table]=t;
    else { _SRV[table]=t; delete _SRV_NEW[table]; }
    delete _PRIME[table];
    /* Every id is noted above, so the next save deletes all of them; what the app
       works with from here is the set with the repeats taken out. */
    if(_REPLACE_ALL[table] && Array.isArray(rows)){ var _n0=rows.length; _collapseRepeats(rows); if(rows.length<_n0) _HEALED[table]=_n0-rows.length; }
    return rows;
  }
  /* Tables saved by replaceAllRows (insert the new set, then delete the old ids).
     Until -448 a save that ran before its table had loaded - the start-up catch-up does
     exactly that - inserted a full copy on top of the server's, and the farm reloaded
     with everything twice. The SA test farm reached 85,328 copies of ONE orchard document
     and 64 of every plan line, which is what made it take minutes to open. */
  var _HEALED=Object.create(null);   // table -> copies dropped on load, for the one clean-up save
  var _REPLACE_ALL={ plan_crops:1, plan_events:1, crop_compliance_docs:1, crop_compliance_log_photos:1,
    crop_compliance_logs:1, crop_compliance_readings:1, orchard_block_docs:1, orchard_compliance_checks:1,
    orchard_compliance_docs:1, orchard_compliance_readings:1, orchard_pricing_others:1, pay_run_applied:1,
    worker_docs:1, worker_leave_log:1, worker_ledger:1 };
  /* Takes out WHOLE-SET repeats, in place. Rows identical apart from id / timestamps /
     position are grouped; each group keeps its size divided by the highest common factor
     of all the group sizes. A set copied 64 times goes back to one copy, and a farmer's
     two genuinely identical entries survive (in an uncopied set the factor is 1 and
     nothing is touched; in a copied one they come back as two). */
  /* A row's content, without the server's bookkeeping or its position. Numbers are
     compared as numbers: the server hands numeric columns back as 6.2 where the app
     sent 6.2, but also 120 for 120.0 - both sides go through Number(). */
  function _rowKey(r, cols){ var o={}; (cols || Object.keys(r)).slice().sort().forEach(function(k){ if(_SRV_SKIP[k] || k==='sort_idx') return; var v=r[k]; if(v===undefined) v=null; o[k]=(typeof v==='string' && /^-?\d+(\.\d+)?$/.test(v)) ? Number(v) : v; }); return JSON.stringify(_canon(o)); }
  function _collapseRepeats(rows){
    if(!rows || rows.length<2) return rows;
    var n=Object.create(null), keys=rows.map(function(r){ return _rowKey(r); });   // not map(_rowKey): the index would arrive as cols
    keys.forEach(function(k){ n[k]=(n[k]||0)+1; });
    var g=0; Object.keys(n).forEach(function(k){ var a=g, b=n[k]; while(b){ var t=a%b; a=b; b=t; } g=a; });
    if(g<2) return rows;
    var seen=Object.create(null), out=[];
    rows.forEach(function(r,i){ var k=keys[i]; seen[k]=(seen[k]||0)+1; if(seen[k]<=n[k]/g) out.push(r); });
    try{ console.warn('AgriInsights: '+rows.length+' rows loaded were the same '+out.length+' repeated '+g+' times - using one copy; the next save clears the rest.'); }catch(e){}
    rows.length=0; Array.prototype.push.apply(rows,out);
    return rows;
  }
  /* Sign-out, or a switch to another farm. Another farm's rows are not ours. */
  function _srvForget(){ _PRIME=Object.create(null); _loadStart(); _lsFolded=Object.create(null); _SRV=Object.create(null); _BGT_SEEN=null; }
  /* -489 F10: the budget as the server holds it - loaded with financeCore, moved on by every budget write that lands.
     budget.save sends only what differs from it: a burst of edits used to upsert every month row and update the farm
     row 2-4 times, once per keystroke. null = never loaded on this device (everything is sent, as before). */
  var _BGT_SEEN = null;
  function _bgtRowKey(y, m, side){ return y + '|' + m + '|' + side; }

  /* ══ -538 DELETED-STAYS-DELETED-BEGIN ══════════════════════════════════════════════════════════════════════════════
     A record deleted on one device came back when another device had the app open: every save sent the WHOLE set of herds, moves,
     fields, sprays and the rest, so a tab that had not heard about the deletion wrote the record again. The same whole-set save stamped
     untouched herds as edited now, and a birth or sale recorded on the phone since then was read as already counted.
     So: a save sends only the rows changed on THIS device since it loaded or last sent them. (Port of the UK -484.) */
  var _PRIME=Object.create(null);   // table -> {key: server row} read just before a catch-up save; never entitles a delete
  var _SRV_NEW=Object.create(null), _AREA_OF=Object.create(null);   // table -> what a load read, until that load is laid over the screen (_settleLoad); table -> its area
  var _DT=/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/;
  function _dtMs(v){ v=String(v).replace(' ','T').replace(/(\.\d{3})\d+/,'$1'); return Date.parse(/(Z|[+-]\d\d(:?\d\d)?)$/.test(v) ? v.replace(/([+-]\d\d)$/,'$1:00') : v+'Z'); }
  function _canon(v){ if(Array.isArray(v)) return v.map(_canon); if(!v || typeof v!=='object') return v;
    var o={}; Object.keys(v).sort().forEach(function(k){ if(v[k]!==undefined) o[k]=_canon(v[k]); }); return o; }
  /* The memory's own copy. The app is handed the same nested objects (a herd's ages, an animal's calvings) and edits them in place,
     which would change the memory with them and hide the edit. */
  function _srvKeep(r){ if(!r || typeof r!=='object') return r; var c=null;
    for(var k in r){ if(r[k] && typeof r[k]==='object'){ if(!c) c=Object.assign({}, r); try{ c[k]=JSON.parse(JSON.stringify(r[k])); }catch(e){} } }
    return c || r; }
  /* A server row as this app would send it back untouched (empty becomes 0, and so on). */
  var _RT={
    livestock_camps:function(r,f){ return campToDb(campFromDb(r),f); }, herds:function(r,f){ return herdToDb(herdFromDb(r),f); },
    herd_classes:function(r,f){ return { farm_id:f, herd_local_id:String(r.herd_local_id), class_key:r.class_key, count:Number(r.count)||0, class_value:Number(r.class_value)||0 }; },
    livestock_moves:function(r,f){ return moveToDb(moveFromDb(r),f); }, livestock_treatments:function(r,f){ return treatToDb(treatFromDb(r),f); },
    animals:function(r,f){ return animalToDb(animalFromDb(r),f); }, livestock_breedings:function(r,f){ return breedingToDb(breedingFromDb(r),f); },
    crop_lands:function(r,f){ return landToDb(landFromDb(r),f); }, crop_events:function(r,f){ return cevToDb(cevFromDb(r),f); }, crop_inputs:function(r,f){ return cinToDb(cinFromDb(r),f); },
    orchard_blocks:function(r,f){ var b=obFromDb(r); if(r.markets && r.markets.length) b.markets=r.markets; return obToDb(b,f); }, orchard_pricing:function(r,f){ return opToDb(r.block_local_id,opFromDb(r,[]),f); },
    orchard_sprays:function(r,f){ var x=osFromDb(r); return osToDb(x,x.cropcat||null,f); }, orchard_harvest:function(r,f){ return ohToDb(ohFromDb(r),f); },
    rainfall_gauges:function(r,f){ return rainGaugeToDb(rainGaugeFromDb(r),f); }, rainfall_readings:function(r,f){ return rainReadToDb(rainReadFromDb(r),f); },
    fuel_issues:function(r,f){ return fuelToDb(fuelFromDb(r),f); }, farm_documents:function(r,f){ return docToDb(docFromDb(r),f); },
    category_rules:function(r,f){ return ruleToDb(ruleFromDb(r),f,r.sort_idx); },
    plan_crops:function(r,f){ return planCropToDb(planCropFromDb(r),f,r.sort_idx); }, plan_events:function(r,f){ return planEvtToDb(planEvtFromDb(r),f,r.sort_idx); }
  };
  /* A loaded row of a replace-all table, in the form this app would write it (its id kept), so an untouched plan is not rewritten. */
  function _rawRow(table, r){ r=_srvKeep(r); if(!_REPLACE_ALL[table] || !_RT[table]) return r; try{ return Object.assign({}, r, _RT[table](r, r.farm_id)); }catch(e){ return r; } }
  function _srvUntouched(table, held, row){ if(_srvSame(held,row)) return true;
    try{ return !!_RT[table] && _srvSame(_RT[table](held,row.farm_id), row); }catch(e){ return false; } }
  /* The rows this device has changed or added. Two rows sharing a key go up as before, so the server refuses them out loud. */
  function _srvChanged(table, rows){
    var t=_SRV[table], p=_PRIME[table]; if(!t && !p) return rows;
    var seen=Object.create(null);
    for(var i=0;i<rows.length;i++){ var k0=_srvKey(table,rows[i]); if(k0==null) continue; if(seen[k0]) return rows; seen[k0]=1; }
    return rows.filter(function(r){ var k=_srvKey(table,r); if(k==null) return true;
      if(t && t.echo && t.echo[k]) return !(_srvSame(t.echo[k],r) || (t.rows[k] && _srvSame(t.rows[k],r)));   /* sent this session: against what was last sent */
      var held=(t && t.rows[k]) || (p && p[k]); return !(held && _srvUntouched(table,held,r)); });
  }
  function _srvEcho(table, rows){ _srvWrote(table, rows); if(!CAN_UPDATED_AT) _srvSent(table, rows);
    var t=_SRV[table]; t.echo=t.echo||Object.create(null); rows.forEach(function(r){ var k=_srvKey(table,r); if(k!=null) t.echo[k]=_srvKeep(r); }); }
  async function _sendRows(table, rows, conflict){ if(!rows.length) return;
    const e=(await client().from(table).upsert(rows,{onConflict:conflict||'farm_id,local_id'})).error; if(e) throw e; _srvEcho(table, rows); }
  async function _sendChanged(table, rows, conflict){ return _sendRows(table, _srvChanged(table, rows), conflict); }

  /* The two cases a changed-rows save cannot settle on its own: the LAST record of its kind (the server's list is then empty, and an
     empty list never wipes a device - it can also mean a failed read), and a device with unsent changes from an earlier visit, which
     sends before it loads. Both ask the server which records somebody deleted (deleted_rows, written by the database itself on every
     delete: 02-database/sa_deleted_rows.sql). No table, or no answer: nothing is dropped. */
  var _DEL={ livestock:['ST_LS',{ herds:'herd', livestock_camps:'camps', animals:'animals', livestock_moves:'moves' }],
    crops:['ST_CROP',{ crop_lands:'lands', crop_events:'events' }], orchard:['ST_FRUIT',{ orchard_blocks:'blocks' }], workers:['ST_WORK',{ workers:'workers' }] };
  var _DEL_TO={ herds:function(x,f){ return herdToDb(x,f); }, livestock_camps:function(x,f){ return campToDb(x,f); }, animals:function(x,f){ return animalToDb(x,f); },
    livestock_moves:function(x,f){ return moveToDb(x,f); }, crop_lands:function(x,f){ return landToDb(x,f); }, crop_events:function(x,f){ return cevToDb(x,f); }, orchard_blocks:function(x,f){ return obToDb(x,f); } };
  async function _delMarks(fid){ try{ const r=await selectAll(function(){ return client().from('deleted_rows').select('table_name,local_id,was').eq('farm_id',fid).order('id'); });
      if(r.error) return null; var m=Object.create(null); (r.data||[]).forEach(function(x){ m[x.table_name+'|'+x.local_id]=x; }); return m; }catch(e){ return null; } }
  /* unsent: this device may hold an edit nobody has seen, so only a record exactly as it was when deleted is dropped. */
  function _delDrop(area, marks, fid, unsent){ var D=_DEL[area], st=D && global[D[0]], n=0; if(!st || !marks) return 0;
    Object.keys(D[1]).forEach(function(tb){ var p=D[1][tb]; if(!Array.isArray(st[p])) return;
      var keep=st[p].filter(function(x){ var m=x && x.id!=null && marks[tb+'|'+String(x.id)]; if(!m) return true; if(!unsent) return false;
        try{ return !(m.was && _DEL_TO[tb] && _srvUntouched(tb, m.was, _DEL_TO[tb](x,fid))); }catch(e){ return true; } });
      if(keep.length!==st[p].length){
        /* A dropped field takes its planning lines with it, every season's (-539), as the Delete button does, or the crop stays in this
           device's forecast. Not while the plan has an unsent edit. */
        if(tb==='crop_lands' && global.ST_PLAN && Array.isArray(global.ST_PLAN.crops) && !sync.isUnsent('plan')){
          var off=Object.create(null); st[p].forEach(function(x){ if(keep.indexOf(x)<0 && x.planId) off[x.planId]=1; });
          global.ST_PLAN.crops=global.ST_PLAN.crops.filter(function(c){ return !(c && c.linkId && off[c.linkId]); }); }
        n+=st[p].length-keep.length; st[p]=keep; } });
    return n; }
  /* Just before a load is laid over the screen: got = {livestock, crops, orchard, workers} as the server returned them. */
  async function _settleDeleted(got){
    var fid=farm.active(), L=function(a){ return !!(a && a.length); }; if(!fid || !got) return 0;
    var empty={ livestock:got.livestock && !L(got.livestock.herds) && !L(got.livestock.camps) && !L(got.livestock.animals), crops:got.crops && !L(got.crops.lands) && !L(got.crops.events) && !L(got.crops.inputs),
      orchard:got.orchard && !L(got.orchard.blocks), workers:got.workers && !L(got.workers.workers) };
    var ask=Object.keys(empty).filter(function(a){ var st=global[_DEL[a][0]]; return empty[a] && !sync.isUnsent(a) && st && Object.keys(_DEL[a][1]).some(function(t){ return L(st[_DEL[a][1][t]]); }); });
    if(!ask.length) return 0;
    var marks=await _delMarks(fid), n=0; if(marks) ask.forEach(function(a){ n+=_delDrop(a, marks, fid, false); }); return n;
  }
  /* A catch-up save runs before anything has loaded: read what the server holds first, so untouched records are not sent. */
  var _PRIME_T={ livestock:['livestock_camps','herds','herd_classes','livestock_moves','livestock_treatments','animals','livestock_breedings'],
    crops:['crop_lands','crop_events','crop_inputs'], orchard:['orchard_blocks','orchard_pricing','orchard_sprays','orchard_harvest','orchard_compliance_items'], plan:[],
    workers:['workers','pay_runs','payroll_entries'], loans:['loans','overdrafts','coop_accounts'], rain:['rainfall_gauges','rainfall_readings'], fuel:['fuel_issues'], documents:['farm_documents'], rules:['category_rules'] };
  async function _catchPrime(area){
    var fid=farm.active(); if(!fid) return;
    try{
      var T=(_PRIME_T[area]||[]).filter(function(t){ return !(_SRV[t] && _SRV[t].loaded); });
      var got=await Promise.all([ _DEL[area] ? _delMarks(fid) : null ].concat(T.map(function(t){ return selectAll(function(){ return client().from(t).select('*').eq('farm_id',fid); }).catch(function(){ return null; }); })));
      T.forEach(function(t,i){ var r=got[i+1]; if(!r || r.error || !r.data) return; var m=_PRIME[t]=Object.create(null); r.data.forEach(function(x){ var k=_srvKey(t,x); if(k!=null) m[k]=x; }); });
      if(got[0]) _delDrop(area, got[0], fid, true);
    }catch(e){ try{ console.warn('catch-up check skipped', e); }catch(_){} }
  }
  /* A load that was read but NOT laid over the screen (the area still has something unsent) must not become what this device is compared
     with: the screen still shows the older copy, and every row another device changed or deleted would look like an edit made here. */
  var _LAID_T={ plan:['plan_crops','plan_events'], workers:['worker_ledger','worker_leave_log','worker_docs','pay_run_applied'],
    livestock:['livestock_benchmarks','livestock_health'], orchard:['orchard_block_docs','orchard_pricing_others','orchard_compliance_docs','orchard_compliance_checks','orchard_compliance_readings'],
    crops:['crop_compliance_areas','crop_compliance_logs','crop_compliance_docs','crop_compliance_readings','crop_compliance_log_photos'] };
  Object.keys(_PRIME_T).concat(Object.keys(_LAID_T)).forEach(function(a){ if(a!=='rain') (_PRIME_T[a]||[]).concat(_LAID_T[a]||[]).forEach(function(t){ _AREA_OF[t]=a; }); });   /* the rain book is merged, not laid */
  function _loadStart(){ _SRV_NEW=Object.create(null); _lsFoldNew=null; }
  /* got: area -> what hydrate had to lay (nothing when that load failed). Laid: the load becomes the memory. Not laid: it is dropped. */
  function _settleLoad(got){ Object.keys(got||{}).forEach(function(a){ var laid=!!got[a] && !sync.isUnsent(a);
      Object.keys(_SRV_NEW).forEach(function(t){ if(_AREA_OF[t]!==a) return; if(laid) _SRV[t]=_SRV_NEW[t]; delete _SRV_NEW[t]; });
      if(a==='livestock'){ if(laid && _lsFoldNew) _lsFolded=_lsFoldNew; _lsFoldNew=null; } }); }
  /* A background look at the server (aiRepullShared) adds the rows this tab has never seen and leaves everything else in the memory
     alone: the tab keeps its own herds and older copies, so they have to be compared with what IT loaded. */
  function _srvSeenNew(table, rows, peek){ if(peek && _SRV[table]) _srvWrote(table, rows); else _srvNote(table, rows); }
  /* The rain book is merged into the device's own, never replaced: a row it already held stays as it was here, and is not an edit. */
  function _srvHeld(table, rows){ var t=_SRV[table]; if(!t) return; t.echo=t.echo||Object.create(null);
    (rows||[]).forEach(function(r){ var k=_srvKey(table,r); if(k!=null && t.rows[k]) t.echo[k]=_srvKeep(r); }); }
  /* ══ -538 DELETED-STAYS-DELETED-END ══ */

  /* Server bookkeeping, not content - never part of the changed/unchanged test. */
  var _SRV_SKIP={ updated_at:1, created_at:1, id:1 };
  function _srvSame(prev,row){
    if(!prev) return false;
    for(var k in row){
      if(!Object.prototype.hasOwnProperty.call(row,k) || _SRV_SKIP[k]) continue;
      var a=row[k], b=prev[k];
      if(a===b) continue;
      /* Empty is empty. Every *ToDb in this file writes `x || null`, so a column the
         server is holding as '' and a row rebuilding it as null are the same fact,
         and calling that a change would mean no row was ever seen as unchanged.
         Deliberately NOT extended to false or 0: `leaving` on a livestock move is
         three-state, where absent and false mean different things. */
      var aE=(a===null||a===undefined||a===''), bE=(b===null||b===undefined||b==='');
      if(aE && bE) continue;
      if(aE !== bE) return false;
      if(typeof a==='object' || typeof b==='object'){
        try{ if(JSON.stringify(_canon(a))===JSON.stringify(_canon(b))) continue; }catch(e){}   /* -538: Postgres hands jsonb back with its keys in another order */
        return false;
      }
      /* Postgres hands numerics back as numbers or as strings depending on the
         column type, so compare loosely rather than calling every numeric row
         changed. Being wrong in this direction is safe: a row wrongly called
         changed is simply written the way it is written today. */
      if(String(a)===String(b)) continue;
      if(typeof a==='string' && typeof b==='string' && _DT.test(a) && _DT.test(b)){ if(_dtMs(a)===_dtMs(b)) continue; return false; }   /* -538: the same moment, written two ways */
      var na=Number(a), nb=Number(b);
      if(typeof a!=='boolean' && typeof b!=='boolean' &&
         a!=='' && b!=='' && !isNaN(na) && !isNaN(nb) && na===nb) continue;
      return false;
    }
    return true;
  }

  /* Carry the held edit time on a row we have not touched; say nothing about a row
     we have. Upserts only - a plain .insert() has no stored row to be stale
     against, and a .update() patch that omits updated_at already leaves the
     trigger to stamp server now(). */
  function _srvStamp(table,row){
    if(!CAN_UPDATED_AT || !row || typeof row!=='object') return row;
    if(Object.prototype.hasOwnProperty.call(row,'updated_at')) return row;   // caller decided
    var t=_SRV[table], k=_srvKey(table,row);
    var prev=(t && k!=null) ? t.rows[k] : null;
    if(prev && prev.updated_at && _srvSame(prev,row)) row.updated_at=prev.updated_at;
    return row;
  }
  function _srvPrep(table,vals){
    if(!CAN_UPDATED_AT) return vals;
    try{
      if(Array.isArray(vals)){ for(var i=0;i<vals.length;i++) _srvStamp(table,vals[i]); }
      else _srvStamp(table,vals);
    }catch(e){}
    return vals;
  }

  /* ---- what the server actually kept (-415) --------------------------------------
     _srvStamp above can only be as honest as the memory it reads. These three keep
     that memory equal to the server's own copy instead of to a snapshot taken when
     the table loaded. */
  var _srvKept = [];

  /* Ask for the rows back, then hand them to the memory. In this library a later
     .select() from the caller REPLACES this one, so a caller that wants its own
     columns still gets them, and one that only reads .error is unaffected. Every
     table either app writes was read as the signed-in farmer before this shipped
     (38 on SA, 35 on UK), so asking cannot turn a working save into a refusal. */
  function _srvWatch(table, verb, sent, b){
    if(!CAN_UPDATED_AT || !b || typeof b.then !== 'function') return b;
    try{
      if(typeof b.select === 'function') b.select();
      var _then = b.then;
      b.then = function(ok, no){
        return _then.call(b, function(r){
          try{ _srvSettled(table, verb, sent, r); }catch(e){}
          return ok ? ok(r) : r;
        }, no);
      };
    }catch(e){}
    return b;
  }

  /* A row the server hands back IS the server's copy, so it replaces whatever the
     memory held - never merged into it: a half-answer that kept old values for the
     columns it did not carry would be a memory that lies in the one direction that
     costs an edit. Replacing at worst forgets, and a forgotten row is simply written
     without an edit time, which always lands. */
  function _srvSettled(table, verb, sent, res){
    if(!res || res.error) return;
    var rows = res.data; if(!rows) return;
    if(!Array.isArray(rows)) rows = [rows];
    if(!rows.length) return;
    var t = _SRV[table];
    if(!t){ t = _SRV[table] = { rows:Object.create(null), ids:[], maxUa:false }; }
    var byKey = Object.create(null);
    rows.forEach(function(r){
      var k = _srvKey(table, r);
      if(k == null) return;
      byKey[k] = r; t.rows[k] = r;
    });
    if(verb !== 'upsert') return;
    /* What went up against what came back. They differ only when guard_updated_at
       kept the stored row - which now means one thing: this device sent values it
       had not changed and another device has edited that row since. Keeping theirs
       is right; saying nothing about it is how this went unseen for a month. */
    (Array.isArray(sent) ? sent : [sent]).forEach(function(row){
      if(!row || typeof row !== 'object') return;
      if(!Object.prototype.hasOwnProperty.call(row, 'updated_at')) return;
      var k = _srvKey(table, row); if(k == null) return;
      var got = byKey[k]; if(!got || _srvSame(got, row)) return;
      _srvKept.push({ table:table, key:k, at:Date.now() });
      if(_srvKept.length > 50) _srvKept.shift();
      try{ console.warn('AgriInsights: ' + table + ' - the server kept its own copy of a row this '
        + 'device sent unchanged. Another device has edited it since; taking the server version.'); }catch(e){}
    });
  }

  /* The identities of rows this device loaded from `table` that the farmer has
     since removed - the only rows a prune is entitled to delete.
       keep   : {identity: 1} the caller still holds
       field  : the column carrying the identity
       filter : optional, to scope to one parent (a herd's classes, say)
     Returns null when the table was never loaded: the caller must then prune
     nothing rather than guess. */
  function _srvGone(table,keep,field,filter){
    var t=_SRV[table];
    if(!t) return null;
    var out=[];
    Object.keys(t.rows).forEach(function(k){
      var r=t.rows[k];
      if(filter && !filter(r)) return;
      var v=r[field];
      if(v===undefined||v===null||v==='') return;
      v=String(v);
      if(!keep[v] && out.indexOf(v)<0) out.push(v);
    });
    return out;
  }
  /* Server primary keys this device loaded - the scope for a replace-all child
     table, whose rows are positional and have no identity of their own. */
  function _srvIds(table){ var t=_SRV[table]; return t ? t.ids.slice() : null; }
  /* -491: the rows this device loaded (or wrote) that its copy no longer holds - a keyed prune, never replace-all */
  function _srvGoneIds(table, keepKeys, filter){
    var t=_SRV[table]; if(!t) return null; var out=[];
    Object.keys(t.rows).forEach(function(k){ var r=t.rows[k]; if(!r || r.id==null) return; if(filter && !filter(r)) return; if(!keepKeys[k]) out.push(r.id); });
    return out;
  }
  /* Rows THIS device wrote belong in its row memory too. The memory was only ever filled
     by a load, so a row added and then removed in the same session was never in it: the
     prune skipped it, the server kept it, and it came back on the next load - proven on
     both live test accounts with a filing rule (14 Sep 2026). Only rows the memory does
     not already hold are added: a loaded row keeps the server's copy, whose updated_at
     is what stops an unchanged row reading as freshly edited on the next save. Rows
     another device wrote are still never in here, so they are still never pruned. */
  function _srvWrote(table, rows){
    var t = _SRV[table];
    if(!t){ t = _SRV[table] = { rows:Object.create(null), ids:[], maxUa:false }; }
    (rows||[]).forEach(function(r){ var k = _srvKey(table, r); if(k != null && !(k in t.rows)) t.rows[k] = _srvKeep(r); });
  }
  /* After an upsert the rows sent ARE the server's now (only used where the server does not hand its own copy back). */
  function _srvSent(table, rows){
    var t = _SRV[table];
    if(!t){ t = _SRV[table] = { rows:Object.create(null), ids:[], maxUa:false }; }
    (rows||[]).forEach(function(r){ var k = _srvKey(table, r); if(k != null) t.rows[k] = _srvKeep(r); });
  }
  /* And a row the prune has deleted leaves the memory, so the next save does not try again. */
  function _srvForgetRows(table, field, values, filter){
    var t = _SRV[table]; if(!t || !values || !values.length) return;
    var gone = Object.create(null); values.forEach(function(v){ gone[String(v)] = 1; });
    Object.keys(t.rows).forEach(function(k){ var r = t.rows[k];
      if(filter && !filter(r)) return;
      if(gone[String(r[field])]){ delete t.rows[k]; if(t.echo) delete t.echo[k]; if(_PRIME[table]) delete _PRIME[table][k]; } });
  }

  /* The scoped form of "delete everything for this farm, then insert my copy".
     A replace-all child table (compliance logs and docs, plan rows, the worker
     ledger) holds positional rows with no identity of their own, so the only
     honest scope is time: delete what was already there when this device loaded,
     and leave anything written since - by the phone, or by another desktop -
     alone. The boundary is the newest edit time the SERVER gave us, never this
     device's clock.

     Two deliberate fallbacks, both of which prefer a visible duplicate to a
     silent deletion:
       - table never loaded here: prune nothing, warn once.
       - no updated_at column (agriinsights-13-relational-sync.sql not run):
         keep today's whole-table replace, because there is no way to tell new
         rows from old ones. */
  /* ---- stock reconciliation: what the moves ledger says the count should be ----
     A herd's qty is NOT the sum of its moves. A herd is created with an opening
     number the farmer types and moves accrue from there, so "recount from the
     ledger" has no starting point. The answerable question is narrower: which
     moves is the stored count not counting yet?

     A move created AFTER its herd row was last written is one of them - the phone
     records a birth, and the herds row still carries the number this desktop wrote
     before that. The test only became truthful once an unchanged herd row stopped
     bumping its own updated_at on every save (see ROW MEMORY above); before that,
     every herd looked freshly written whether or not anything had changed.

     Sign rule, kept identical to _lsAdjustHead in index.html - the two must never
     drift: born and bought add, promote shifts heads between classes and nets to
     zero, and sold / died / slaughter / stolen / missing / traded take away.
     A move already carries its resolved class (lsRecordMove fills in the young
     class for a birth before it writes the record), so the classes move with it. */
  var _LS_ADDS  = { born:1, bought:1 };
  var _LS_NEUTRAL = { promote:1 };
  function _lsPendingMoves(herdRows, moveRows){
    var writtenAt = {};
    (herdRows||[]).forEach(function(r){
      if(r && r.local_id!=null) writtenAt[String(r.local_id)] = r.updated_at || null;
    });
    var out = {};
    (moveRows||[]).forEach(function(m){
      if(!m || m.herd_local_id==null) return;
      var reason = String(m.reason||'');
      if(_LS_NEUTRAL[reason]) return;
      var hid = String(m.herd_local_id), saved = writtenAt[hid];
      /* No timestamp either side and there is no way to tell - say nothing rather
         than double-count a move the stored figure already includes. */
      if(!saved || !m.created_at) return;
      if(!(m.created_at > saved)) return;            // already in the stored count
      var q = parseInt(m.qty,10)||0; if(q<=0) return;
      var signed = _LS_ADDS[reason] ? q : -q;
      var o = out[hid] || (out[hid] = { delta:0, n:0, cls:{} });
      o.delta += signed; o.n++;
      if(m.cls) o.cls[String(m.cls)] = (o.cls[String(m.cls)]||0) + signed;
    });
    return out;
  }

  /* After a replace-all save, the rows this device holds are the ones it just
     wrote. Without this the SECOND save of a session still points at the ids it
     LOADED - already deleted by the first save - so the first save's rows survive
     the prune and the second inserts alongside them. A harness in 06-tools caught
     the table growing 1 -> 3 -> 4 across three edits. */
  function _srvSetIds(table, ids){
    var t = _SRV[table];
    if(!t){ t = _SRV[table] = { rows:Object.create(null), ids:[], maxUa:false }; }
    t.ids = (ids||[]).slice();
  }
  /* The scoped replace-all: insert what the farmer holds, then remove only the rows
     THIS device loaded or last wrote. Returns an error rather than throwing, which
     is the contract every call site here already expects.

     Two rules it will not bend:
       - insert BEFORE delete, so a failed write leaves the previous state standing
         rather than an empty table;
       - a table this device never loaded is pruned NOT AT ALL. Reading its ids now
         and deleting them destroys rows another device wrote, which is the whole
         hazard this registry exists to prevent.
     It used to insert the whole set regardless, on the reasoning that "at worst it
     doubles once and corrects itself". It did not: the start-up catch-up runs before
     the load on EVERY open that follows an unsent save, the doubled set loads, and the
     next save writes it back - the SA test farm reached 64 copies of its plan and
     85,328 of one document (-448). So an unloaded table is now MERGED: only the rows
     the server does not already hold are added, and nothing is deleted. */
  async function replaceAllRows(table, fid, rows){
    try {
      /* Only a LOAD entitles a prune. The write watcher (_srvSettled) also creates a memory
         for a table it sees a reply from - with no ids - and that read as "loaded, and
         empty": the next save inserted everything and deleted nothing (-448). */
      var oldIds = (_SRV[table] && _SRV[table].loaded) ? _srvIds(table) : null;
      if (oldIds === null){
        /* Not loaded on this device yet (the start-up catch-up sends before the load).
           Add only what the server lacks - counted, so two genuinely identical entries
           stay two - and delete nothing. The load that follows notes every id, and the
           first save after it is a proper replace. */
        var cur = await selectAll(function(){ return client().from(table).select('*').eq('farm_id', fid); });
        if (cur && cur.error) return cur.error;
        /* Compared on the columns THIS device sends: the server row also carries ones it
           does not (a document's url, a path), which would make nothing ever match. */
        var cm = Object.create(null); (rows||[]).forEach(function(r){ Object.keys(r).forEach(function(k){ cm[k]=1; }); });
        var cols = Object.keys(cm), have = Object.create(null);
        ((cur && cur.data) || []).forEach(function(r){ var k=_rowKey(r, cols); have[k]=(have[k]||0)+1; });
        var add = (rows||[]).filter(function(r){ var k=_rowKey(r, cols); if(have[k]>0){ have[k]--; return false; } return true; });
        if (add.length){
          var ins0 = await client().from(table).insert(add);
          if (ins0.error) return ins0.error;
        }
        return null;
      }
      /* -538: a set the same as the one loaded (or last written) is not written again. Compared on the columns sent. */
      var T = _SRV[table];
      if (T.raw && T.raw.length === (rows||[]).length){
        var cs = Object.create(null); (rows||[]).forEach(function(r){ Object.keys(r).forEach(function(k){ cs[k]=1; }); });
        var sc = Object.keys(cs), sk = function(r){ return _rowKey(r, sc); };
        if ((rows||[]).map(sk).sort().join('\n') === T.raw.map(sk).sort().join('\n')) return null;
      }
      /* -538: another device has rewritten or removed rows this one loaded (its ids are no longer there). Writing the whole set would
         bring back what was deleted there and double the rest, so only the lines added or removed HERE go: added = held now, not at the
         load; removed = the other way round. It stays that way until the next load brings both copies together. */
      var moved = !!T.moved;
      if (!moved && oldIds.length){
        var ci = await selectAll(function(){ return client().from(table).select('id').eq('farm_id', fid); }); if (ci.error) return ci.error;
        var on = Object.create(null); (ci.data||[]).forEach(function(r){ on[r.id]=1; }); moved = oldIds.some(function(id){ return !on[id]; });
      }
      if (moved && T.raw){
        var cv = Object.create(null); (rows||[]).concat(rows && rows.length ? [] : T.raw).forEach(function(r){ Object.keys(r).forEach(function(k){ if(!_SRV_SKIP[k]) cv[k]=1; }); });
        var vc = Object.keys(cv), key = function(r){ return _rowKey(r, vc); };
        var less = function(a, b){ var n = Object.create(null); b.forEach(function(r){ var k=key(r); n[k]=(n[k]||0)+1; }); return a.filter(function(r){ var k=key(r); if(n[k]>0){ n[k]--; return false; } return true; }); };
        var plus = less(rows||[], T.raw), off = less(T.raw, rows||[]), offIds = [];
        if (off.length){
          var now = await selectAll(function(){ return client().from(table).select('*').eq('farm_id', fid); }); if (now.error) return now.error;
          var want = Object.create(null), here = Object.create(null); (now.data||[]).forEach(function(r){ here[r.id]=1; });
          off.forEach(function(r){ if(r.id!=null && here[r.id]){ offIds.push(r.id); here[r.id]=0; return; } var k=key(r); want[k]=(want[k]||0)+1; });
          (now.data||[]).forEach(function(r){ if(!here[r.id]) return; var k=key(_rawRow(table,r)); if(want[k]>0){ want[k]--; offIds.push(r.id); } });
        }
        if (plus.length){ var ep = (await client().from(table).insert(plus)).error; if (ep) return ep; }
        for (var oi = 0; oi < offIds.length; oi += 100){ var eo = (await client().from(table).delete().in('id', offIds.slice(oi, oi + 100))).error; if (eo) return eo; }
        T.raw = (rows||[]).map(_srvKeep); T.moved = true; return null;
      }
      var newIds = [];
      if (rows && rows.length){
        var ins = await client().from(table).insert(rows).select('id');
        if (ins.error) return ins.error;                 // old rows still standing
        newIds = (ins.data || []).map(function(r){ return r.id; });
      }
      for (var i = 0; i < oldIds.length; i += 100){
        var e = (await client().from(table).delete().in('id', oldIds.slice(i, i + 100))).error;
        if (e) return e;
      }
      _srvSetIds(table, newIds); _SRV[table].raw = (rows||[]).map(_srvKeep);   /* -538: what the server now holds */
      return null;
    } catch(err){ return err; }
  }

  function dbToApp(r) {
    return {
      id:       r.id,
      date:     r.txn_date,
      amt:      Number(r.amount),
      cat:      _appCat(catToCode(r.category_id)),
      type:     r.type,
      desc:     r.description || '',
      method:   r.payment_method || '',
      ref:      r.reference || '',
      note:     r.note || '',
      accountId: r.account_id || null,
      recur:    r.recurring_id || null,
      batch:    r.import_batch_id || null,
      qty:      (r.quantity != null) ? Number(r.quantity) : undefined,
      unit:     r.unit || undefined,
      ent:      r.enterprise || undefined,
      source:   r.source || undefined,
      cuid:     r.client_uid || undefined,
      party:    r.counterparty || undefined,
      /* Comes back as a path, not an image. The viewer swaps it for a short-lived
         signed URL on demand, the same way asset and worker documents work. */
      receipt:  r.receipt_path ? { url:r.receipt_path, name:r.receipt_name || 'receipt',
                                   kind:r.receipt_kind || 'image' } : undefined,
      /* When the row reached the farm account. Rows that arrived together came from the
         same import, which is how imports made before we recorded them are grouped. */
      _added:   r.created_at || undefined,
      /* The server's answer whenever it has the column - false included. It used to be
         "true or nothing", and preservePendingTxns fills a missing flag from the local row,
         so once this computer had confirmed a line nothing could un-confirm it: the phone's
         Undo after its Accept had gone up (or any other device) set cat_confirmed=false,
         the pull read "nothing", the stale local true was laid back over it - and the
         computer's next save of the row wrote true to the server again (19 Sep 2026).
         _txNeedsLook reads it as truthy/falsy, so false and "never asked" still mean the
         same there. Undefined only when the database has no such column. */
      _catOk:   (r.cat_confirmed === true) ? true : (r.cat_confirmed === false ? false : undefined),
      /* Null is a real answer here: "settled, but we were not recording what it was told". */
      _catOkCat: r.cat_ok_cat_id || null,
      /* The asset this payment bought, as the server's uuid. Deliberately NOT converted
         to a local ST_ASSETS id here: assets may not be loaded yet when transactions
         arrive, and the loans code already shows what happens then — loanFromDb sets
         _assetUuid with a comment saying it is "resolved to a local id after assets
         load", and nothing anywhere does that, so a loan's asset link is lost on every
         cloud round-trip. txLinkedAsset() resolves at the point of use instead, which
         cannot race the load order. */
      _assetUuid: r.asset_id || undefined,
      /* The server's answer, false included, for the same reason as _catOk: it is also
         laid over from the local row when missing. False and never-asked read the same
         (the question is asked again); only a truthy value settles it. */
      _dedOk:     (r.ded_confirmed === true) ? true : (r.ded_confirmed === false ? false : undefined),
      _capOk:     (r.cap_confirmed === true) ? true : undefined
    };
  }

  // ---- import batches -------------------------------------------------------
  /* The panel's record of "where did these rows come from". Ids are generated client-side
     as UUIDs so an import works offline and re-syncs without creating duplicates. */
  const importBatch = {
    async list(farmId) {
      const fid = farmId || farm.active(); if (!fid) return [];
      const { data, error } = await selectAll(() => client()
        .from('import_batches').select('*').eq('farm_id', fid)
        .order('imported_at', { ascending: false }));
      if (error) throw error;
      return (data || []).filter(b => b.status !== 'undone').map(b => ({
        id:     b.id,
        source: b.source || 'Import',
        rows:   (b.txn_count != null) ? Number(b.txn_count) : 0,
        when:   b.imported_at || null,
        kind:  (b.meta && b.meta.kind)  || 'file',
        span:  (b.meta && b.meta.span)  || '',
        note:  (b.meta && b.meta.note)  || ''
      }));
    },
    /* The id is minted on this device and is the row's key, so an upsert makes a
       retry write the same batch rather than fail on the key (-411). */
    async create(batch, farmId) {
      const fid = farmId || farm.active(); if (!fid || !batch) return null;
      const { data, error } = await client().from('import_batches').upsert({
        id:          batch.id,
        farm_id:     fid,
        source:      batch.source || 'Import',
        txn_count:   batch.rows || 0,
        status:      'active',
        imported_at: batch.when || new Date().toISOString(),
        meta:        { kind: batch.kind || 'file', span: batch.span || '', note: batch.note || '' }
      }, { onConflict: 'id' }).select().single();
      if (error) throw error;
      return data;
    },
    async remove(id) {
      if (!id) return;
      /* Mark rather than delete: the transactions carry this id as a foreign key, and a
         hard delete would either fail or orphan them depending on the constraint. */
      const { error } = await client().from('import_batches')
        .update({ status: 'undone' }).eq('id', id);
      if (error) throw error;
    }
  };

  // ---- 6. LOAD FINANCE CORE ------------------------------------------------
  /* PostgREST caps every select at `max-rows` (1000 on Supabase) — a farm with more rows
     than that silently loaded only the first 1000, understating every total, report and tax
     figure with no warning. buildQuery must return a FRESH builder each call (a builder can't
     be re-awaited). Returns the same {data, error} shape as a normal select, so call sites
     barely change.
     -490 (B9 D1, one rule for both apps): the read stops on the EXACT total, whatever the
     project's "Max rows" setting is. The first page asks for the count (Prefer: count=exact ->
     Content-Range), and the read ends when fetched = total. A short page alone never ends it:
     with Max rows below the page size every page is "short", and stopping there lost rows
     silently. The next page starts after the rows actually received (not after pageSize), so
     a cap below, equal to or above the page size reads every row; the remaining pages are
     asked for together once the first page shows what one page holds. Without a count (an
     older client or a stand-in) the read goes on until an empty page - slower, never short. */
  async function selectAll(buildQuery, pageSize) {
    pageSize = pageSize || 1000;
    let out = [];
    const q0 = buildQuery();
    try { if (q0 && q0.headers && typeof q0.headers.append === 'function') q0.headers.append('Prefer', 'count=exact'); } catch (e) {}
    const r0 = await q0.range(0, pageSize - 1);
    if (r0.error) return { data: null, error: r0.error };
    const first = r0.data || [];
    out = out.concat(first);
    const total = (typeof r0.count === 'number' && isFinite(r0.count)) ? r0.count : null;
    if (total != null) {
      if (out.length >= total || !first.length) return { data: out, error: null };
      /* One page holds first.length rows on this project: ask for the rest at once. */
      const per = first.length, starts = [];
      for (let f = out.length; f < total; f += per) starts.push(f);
      const pages = await Promise.all(starts.map(function (f) { return buildQuery().range(f, f + per - 1); }));
      for (let i = 0; i < pages.length; i++) {
        if (pages[i].error) return { data: null, error: pages[i].error };
        const rows = pages[i].data || [];
        out = out.concat(rows);
        /* A page that came back shorter than asked (rows removed while reading, or a cap that
           varies): read on, one page at a time from where the rows stop, until the total. */
        if (rows.length < Math.min(per, total - starts[i])) {
          let from = starts[i] + rows.length;
          out = out.slice(0, from);
          for (let n = 0; n < 100000; n++) {
            if (out.length >= total) break;
            const r = await buildQuery().range(from, from + pageSize - 1);
            if (r.error) return { data: null, error: r.error };
            const more = r.data || [];
            if (!more.length || (first.length && JSON.stringify(more[0]) === JSON.stringify(first[0]))) break;
            out = out.concat(more); from += more.length;
          }
          break;
        }
      }
      return { data: out, error: null };
    }
    /* No count: page on from the rows received until an empty page. A server (or stand-in) that
       ignores range() sends page one again - that ends the read too, instead of looping for ever. */
    let from = out.length;
    if (!first.length) return { data: out, error: null };
    const same = function (a, b) { try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; } };
    for (let n = 0; n < 100000; n++) {
      const r = await buildQuery().range(from, from + pageSize - 1);
      if (r.error) return { data: null, error: r.error };
      const rows = r.data || [];
      if (!rows.length || same(rows[0], first[0])) break;
      out = out.concat(rows); from += rows.length;
    }
    return { data: out, error: null };
  }

  /* -490 (B9 item 4): the column probe of the load in progress, so a read whose column list is
     built from the CAN_* flags (the farms row, the profile, payslips) can wait for it - and every
     other read can start without it. */
  let _capsP = null;
  const _noop = function () {};
  const load = {
    capsReady() { return _capsP ? _capsP.then(_noop, _noop) : Promise.resolve(); },
    async financeCore(farmId) {
      if (!farmId) throw new Error('No active farm');
      const _readAt = Date.now();   /* -533 PH-023 (UK -468): when this read began, so the merge can tell a row deleted elsewhere from one synced during the read */
      /* -490 (B9 item 4): the categories, the column probe, the import records and the four list
         reads go out together - none of them needs another's answer. Two orders are kept:
           · the farms row's column list is built from CAN_* flags, so it waits for the probe;
           · rows are MAPPED (dbToApp, category ids -> names) only after the categories are in.
         It was categories -> probe -> imports -> reads, one after another (4 round trips). */
      const catsP = loadCats(farmId);
      _capsP = probeCaps(farmId);          // learn once whether cat_confirmed exists
      /* The import panel's records. Never fatal: a farm with no imports, or a database
         without the table, must still load its transactions. */
      const impP = importBatch.list(farmId).catch(function () { return []; });
      const accP = selectAll(() => client().from('accounts').select('*').eq('farm_id', farmId).order('name'));
      const txnP = selectAll(() => client().from('transactions').select('*').eq('farm_id', farmId).order('txn_date', { ascending: false }));
      /* Promise.resolve: a query builder sends its request each time it is awaited - once only. */
      const budP = Promise.resolve(client().from('budget_months').select('*').eq('farm_id', farmId));
      const recP = Promise.resolve(client().from('recurring').select('*').eq('farm_id', farmId).order('name'));
      [catsP, accP, txnP, budP, recP].forEach(function (p) { Promise.resolve(p).catch(_noop); });   // awaited below; no stray rejection
      await _capsP;
      const fstP = Promise.resolve(client().from('farms').select('budget_income_pattern,budget_expense_pattern,budget_current_month' + (CAN_BUDGET_CATTGT ? ',budget_cat_targets' : '') + (CAN_PROV_PAID ? ',prov_paid' : '') + (CAN_BUDGET_LOCK ? ',budget_locked' : '') + (CAN_TAX_PAID ? ',tax_paid' : '')).eq('id', farmId).single());
      fstP.catch(_noop);
      /* -491: the Spreadsheet - one live budget a year (budget_scenarios) and its cells (budget_cells: category x enterprise x
         month), read with the PAGED reader, this tax year and the two before. Never fatal: without the tables (or on a bad
         moment) bObj.grid stays unset and the device keeps its own copy (ai-auth's hydrate, whitelist 3). */
      let gridP = Promise.resolve(null);
      if (CAN_BUDGET_CELLS && CAN_BUDGET_SCEN) {
        gridP = (async function () {
          try {
            var _fyNow = (typeof global.bgtFY === 'function') ? global.bgtFY() : new Date().getFullYear();
            const [gs, gc] = await Promise.all([
              Promise.resolve(client().from('budget_scenarios').select('*').eq('farm_id', farmId)),
              selectAll(() => client().from('budget_cells').select('*').eq('farm_id', farmId).gte('period_year', _fyNow - 2).order('id'))
            ]);
            return (!gs.error && !gc.error) ? { scen: gs.data || [], rows: gc.data || [] } : null;
          } catch (e) { return null; }
        })();
      }
      await catsP;
      let impBatches = await impP;

      const [acc, txn, bud, rec, fst, grid] = await Promise.all([accP, txnP, budP, recP, fstP, gridP]);
      for (const r of [acc, txn, bud, rec]) if (r.error) throw r.error;
      if (grid) { _srvNote('budget_scenarios', grid.scen); _srvNote('budget_cells', grid.rows); }   /* -491 */
      _srvNote('accounts', acc.data);      _srvNote('transactions', txn.data);
      _srvNote('budget_months', bud.data); _srvNote('recurring', rec.data);

      var bObj = { monthlyIncome: {}, monthlyExpenses: {},
        incomePattern: (fst.data && fst.data.budget_income_pattern) || 'harvest',
        expensePattern: (fst.data && fst.data.budget_expense_pattern) || 'planting',
        currentMonth: (fst.data && fst.data.budget_current_month) || null };
      /* Category targets and the first provisional payment lived only in the browser - and
         this load REPLACES ST.budgets, so the targets were wiped on every sign-in (-449). */
      function _js(v){ if (v == null) return null; try { return (typeof v === 'string') ? JSON.parse(v) : v; } catch (e) { return null; } }
      if (fst.data && fst.data.budget_cat_targets != null) bObj.catTargets = _js(fst.data.budget_cat_targets) || { income:{}, expense:{} };
      var provPaid = (fst.data && fst.data.prov_paid != null) ? _js(fst.data.prov_paid) : null;
      if (fst.data && fst.data.budget_locked != null) bObj.locked = _js(fst.data.budget_locked) || {};   /* -451 */
      var taxPaid = (fst.data && fst.data.tax_paid != null) ? _js(fst.data.tax_paid) : null;   /* -457 */
      if (grid) { try { bObj.grid = gridFromDb(grid.scen, grid.rows); } catch (e) {} }   /* -491: whitelist 1 of 3 */
      (bud.data || []).forEach(function (r) {
        var lbl = ymToLabel(r.period_year, r.period_month);
        if (r.side === 'income') bObj.monthlyIncome[lbl] = Number(r.amount);
        else bObj.monthlyExpenses[lbl] = Number(r.amount);
      });
      /* -489 F10: what the server holds now */
      try {
        var _sr = {}; (bud.data || []).forEach(function (r) { _sr[_bgtRowKey(r.period_year, r.period_month, r.side)] = Number(r.amount) || 0; });
        var _fd = fst.data || {};
        _BGT_SEEN = { rows: _sr, farm: {
          pat: JSON.stringify([_fd.budget_income_pattern || null, _fd.budget_expense_pattern || null, _fd.budget_current_month || null]),
          cat: CAN_BUDGET_CATTGT ? JSON.stringify(_js(_fd.budget_cat_targets)) : undefined,
          prov: CAN_PROV_PAID ? JSON.stringify(_js(_fd.prov_paid)) : undefined,
          lock: CAN_BUDGET_LOCK ? JSON.stringify(_js(_fd.budget_locked)) : undefined,
          tax: CAN_TAX_PAID ? JSON.stringify(_js(_fd.tax_paid)) : undefined } };
      } catch (e) { _BGT_SEEN = null; }

      return {
        accounts:   acc.data || [],
        categories: catMaps.list,
        batches:    impBatches,
        txns:       (txn.data || []).map(dbToApp),
        readAt:     _readAt,
        budgets:    bObj,
        provPaid:   provPaid,
        taxPaid:    taxPaid,
        recurring:  (rec.data || []).map(r => ({
          id: (r.local_id != null && r.local_id !== '') ? r.local_id : r.id,
          name: r.name, type: r.type, amt: Number(r.amount),
          freq: r.frequency, category: _appCat(catToCode(r.category_id)),
          months: r.months || undefined,
          accountId: r.account_id, nextDate: r.next_date, active: r.active
        }))
      };
    },
    /* -536: the tab's repull asks which transactions the server holds now - the id and client_uid of each, nothing else - so a
       sale deleted on the phone leaves this tab without a reload. Rows it has not seen are then read in full (txnsByKeys). */
    async txnKeys(farmId) {
      farmId = farmId || farm.active();
      if (!farmId) throw new Error('No active farm');
      const readAt = Date.now();
      const { data, error } = await selectAll(() => client().from('transactions').select('id,client_uid').eq('farm_id', farmId).order('id'));
      if (error) throw error;
      return { keys: data || [], readAt: readAt };
    },
    async txnsByKeys(farmId, cuids, ids) {
      farmId = farmId || farm.active();
      const out = [];
      const read = async function (col, list) {
        list = (list || []).filter(function (x) { return x != null && x !== ''; });
        for (let i = 0; i < list.length; i += 100) {
          const { data, error } = await client().from('transactions').select('*').eq('farm_id', farmId).in(col, list.slice(i, i + 100));
          if (error) throw error;
          (data || []).forEach(function (r) { out.push(dbToApp(r)); });
        }
      };
      await read('client_uid', cuids);
      await read('id', ids);   /* rows made before client_uid existed have only their id */
      return out;
    },
    async assets(farmId) {
      farmId = farmId || farm.active();
      const { data, error } = await selectAll(() => client().from('assets').select('*').eq('farm_id', farmId).order('created_at'));
      if (error) throw error;
      _assetsSeenFor = farmId;          // this farm's register is now known (-413)
      return (data || []).map(assetToApp);
    },
    async loans(farmId) {
      farmId = farmId || farm.active();
      const [l, o, c] = await Promise.all([
        selectAll(() => client().from('loans').select('*').eq('farm_id', farmId).order('created_at')),
        selectAll(() => client().from('overdrafts').select('*').eq('farm_id', farmId).order('created_at')),
        selectAll(() => client().from('coop_accounts').select('*').eq('farm_id', farmId).order('created_at'))
      ]);
      for (const r of [l, o, c]) if (r.error) throw r.error;
      /* -530: remember the rows the server holds, so a save sends only the facilities that changed (it re-sent all three sets) */
      _srvNote('loans', l.data); _srvNote('overdrafts', o.data); _srvNote('coop_accounts', c.data);
      const out = { loans: [], overdrafts: [], coopAccounts: [], archived: [] };
      (l.data || []).forEach(function (r) { var m = loanFromDb(r); if (r.archived) { m._kind = 'loan'; m.archived = true; out.archived.push(m); } else out.loans.push(m); });
      (o.data || []).forEach(function (r) { var m = odFromDb(r); if (r.archived) { m._kind = 'overdraft'; m.archived = true; out.archived.push(m); } else out.overdrafts.push(m); });
      (c.data || []).forEach(function (r) { var m = coopFromDb(r); if (r.archived) { m._kind = 'coop'; m.archived = true; out.archived.push(m); } else out.coopAccounts.push(m); });
      if (CAN_COOP_TERMS && _migOnce('bmbpay_coop')) _bmbPushNote('loans', _bmbCarry(out.coopAccounts, global.ST_LOANS && global.ST_LOANS.coopAccounts, function (x) { return String(x.id); }, _BMB_COOP_KEYS));   /* -495: once */
      // Reconstruct the monthly paid-marks (ST_LOANS.confirmed) from the loan rows.
      var confMonth = null, confPaid = {};
      (l.data || []).forEach(function (r) { if (r.confirmed_off != null && r.confirmed_month) { confMonth = r.confirmed_month; confPaid[r.local_id] = Number(r.confirmed_off); } });
      out.confirmed = confMonth ? { month: confMonth, paid: confPaid } : null;
      return out;
    }
  };

  // ---- 7. WRITE: TRANSACTIONS ----------------------------------------------
  // client_uid is added by a migration; until it runs we fall back to a plain
  // insert so the app keeps working (no dedupe protection until the SQL is run).
  var _cuidUnsupported = false;
  function _isMissingCuid(err){
    if(!err) return false;
    var m = ((err.message||'') + ' ' + (err.details||'') + ' ' + (err.hint||'')).toLowerCase();
    var c = String(err.code||'');
    return m.indexOf('client_uid') >= 0 || c === 'pgrst204' || c === '42703' || c === '42p10';
  }
  function _warnCuid(err){
    if(_cuidUnsupported) return;
    _cuidUnsupported = true;
    console.warn('AgriInsights: transactions.client_uid not found \u2014 run the offline-outbox migration in Supabase for duplicate-safe sync. (' + ((err&&err.message)||err) + ')');
  }
  const txn = {
    async add(t) {
      const farmId = farm.active();
      await ensureCats();
      const row = appToDb(t, farmId);
      if (row.client_uid && !_cuidUnsupported) {
        const up = await client().from('transactions')
          .upsert(row, { onConflict: 'farm_id,client_uid' }).select().single();
        if (!up.error) return dbToApp(up.data);
        if (!_isMissingCuid(up.error)) throw up.error;
        _warnCuid(up.error);                       // column missing -> fall through to insert
      }
      delete row.client_uid;
      const { data, error } = await client()
        .from('transactions').insert(row).select().single();
      if (error) throw error;
      return dbToApp(data);
    },
    async addMany(list) {                       // bulk upsert (imports / outbox flush) — one round-trip
      if (!list || !list.length) return [];
      const farmId = farm.active();
      await ensureCats();
      const rows = list.map(function (t) { return appToDb(t, farmId); });
      const hasCuid = rows.some(function(r){ return r.client_uid; });
      if (hasCuid && !_cuidUnsupported) {
        const up = await client().from('transactions')
          .upsert(rows, { onConflict: 'farm_id,client_uid' }).select();
        if (!up.error) return (up.data || []).map(dbToApp);
        if (!_isMissingCuid(up.error)) throw up.error;
        _warnCuid(up.error);
      }
      rows.forEach(function(r){ delete r.client_uid; });
      const { data, error } = await client()
        .from('transactions').insert(rows).select();
      if (error) throw error;
      return (data || []).map(dbToApp);          // PostgREST preserves insert order
    },
    async update(id, t) {
      const farmId = farm.active();
      await ensureCats();
      const { data, error } = await client()
        .from('transactions').update(appToDb(t, farmId)).eq('id', id).select().single();
      if (error) throw error;
      return dbToApp(data);
    },
    async remove(id) {
      const { error } = await client().from('transactions').delete().eq('id', id);
      if (error) throw error;
      return true;
    }
  };

  // ---- 8. WRITE: ACCOUNTS / BUDGETS / RECURRING ----------------------------
  const account = {
    async add(a) {
      const { data, error } = await client().from('accounts').insert({
        farm_id: farm.active(), name: a.name, kind: a.kind,
        opening_balance: Number(a.openingBalance || 0), is_default: !!a.isDefault
      }).select().single();
      if (error) throw error;
      return data;
    }
  };
  var MON_ABBR = ['','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function labelToYM(label){ var p = String(label||'').trim().split(/\s+/); var m = MON_ABBR.indexOf(p[0]); return { month: m>0?m:null, year: parseInt(p[1],10) || null }; }
  function ymToLabel(y,m){ return MON_ABBR[m] + ' ' + y; }
  /* -491: the Spreadsheet to and from its rows. Only the farmer's own grid is stored (src 'farm'); a seed is today's budget
     split on the device and never sent. A cell row is kept while it holds money, a note or a formula. */
  function gridFromDb(scen, rows){
    var g = { v: 1, scen: {} };
    (scen || []).forEach(function (r) { if (!r || !r.local_id) return; var yp = (function (v) { try { return (typeof v === "string") ? JSON.parse(v) : v; } catch (e) { return null; } })(r.yp); g.scen[r.local_id] = { fy: +r.fy, name: r.name || 'Budget', live: !!r.is_live, sort: +r.sort_idx || 0, src: 'farm', cells: { income: {}, expense: {} }, fml: {}, notes: {}, yp: (yp && typeof yp === 'object' && !Array.isArray(yp)) ? yp : {} }; if (!('yp' in r)) g.scen[r.local_id]._noYp = true;
      /* -493: the forecast ('fc-<fy>', kind 'forecast'): never live; its What changed, Planning's figures under the farmer's own
         (pv), the link (lk: prices, the stored season) and day 1 (d1) come back from history */
      if (r.kind === 'forecast' && /^fc-\d+$/.test(r.local_id)) { var _h = (function (v) { try { return (typeof v === 'string') ? JSON.parse(v) : v; } catch (e) { return null; } })(r.history) || {}, _s = g.scen[r.local_id];
        _s.kind = 'forecast'; _s.live = false; _s.name = 'Forecast'; _s.org = {}; _s.pv = (_h.pv && typeof _h.pv === 'object') ? _h.pv : {}; _s.hist = Array.isArray(_h.hist) ? _h.hist : []; _s.lk = (_h.lk && typeof _h.lk === 'object') ? _h.lk : {}; _s.bt = (_h.bt && typeof _h.bt === 'object') ? _h.bt : { income: {}, expense: {} }; if (_h.d1) _s.d1 = 1; if (r.approved_at) _s.approvedAt = r.approved_at; }
    });   /* -492: yp */
    (rows || []).forEach(function (r) {
      var s = g.scen[r.scenario_local_id]; if (!s || (r.side !== 'income' && r.side !== 'expense')) return;
      var L = ymToLabel(r.period_year, r.period_month), ent = r.ent_code || 'none', key = r.side + '|' + r.category + '|' + ent + '|' + L, v = Number(r.amount) || 0;
      if (ent !== '*' && v) { var c = s.cells[r.side][r.category] || (s.cells[r.side][r.category] = {}); (c[ent] || (c[ent] = {}))[L] = v; }
      if (r.note) s.notes[key] = r.note; if (r.formula) s.fml[key] = r.formula;
      if (s.kind === 'forecast' && (r.src === 'plan' || r.src === 'you')) s.org[key] = r.src;   /* -493: the cell's origin */
    });
    return g;
  }
  function gridToDb(g, fid){
    var scen = [], cells = [];
    Object.keys((g && g.scen) || {}).forEach(function (id) {
      var s = g.scen[id]; if (!s || s.src !== 'farm') return;
      var _isFc = (s.kind === 'forecast' && /^fc-\d+$/.test(id)); if (_isFc && !CAN_BUDGET_FC) return;   /* -493: no columns yet - the device keeps it */
      var _sr = { farm_id: fid, local_id: id, fy: +s.fy, name: s.name || 'Budget', is_live: _isFc ? false : !!s.live, sort_idx: Math.max(0, Math.round(+s.sort || 0)) };
      if (CAN_BUDGET_FC) { _sr.kind = (s.live && !_isFc) ? 'budget' : 'forecast';
        _sr.history = _isFc ? { hist: (s.hist || []).slice(-200), pv: s.pv || {}, lk: s.lk || {}, bt: s.bt || {}, d1: s.d1 ? 1 : 0 } : {};
        _sr.approved_at = _isFc ? (s.approvedAt || null) : null; }
      if (CAN_BUDGET_YP) _sr.yp = (s.yp && typeof s.yp === 'object') ? s.yp : {};   /* -492: Yield x price, kept with its budget */
      scen.push(_sr);
      var seen = {};
      var add = function (side, cat, ent, L) { var key = side + '|' + cat + '|' + ent + '|' + L; if (seen[key]) return; seen[key] = 1; var ym = labelToYM(L); if (!ym.month || !ym.year) return;
        var amt = (ent === '*') ? 0 : (Number((((s.cells[side] || {})[cat] || {})[ent] || {})[L]) || 0), note = (s.notes || {})[key] || null, f = (s.fml || {})[key] || null;
        if (!amt && !note && !f && !(s.kind === 'forecast' && s.org && s.org[key] === 'you')) return;
        var _row = { farm_id: fid, scenario_local_id: id, period_year: ym.year, period_month: ym.month, side: side, category: cat, ent_code: ent, amount: amt, note: note, formula: f };
        if (CAN_BUDGET_FC) { var _o = (s.kind === 'forecast' && s.org) ? (s.org[key] || null) : null; if (_o === 'plan' && s.relink && s.relink[key]) _o = 'relink'; _row.src = _o; }   /* -493: 'relink' = the farmer put it back on Planning (the trigger stores 'plan') */
        cells.push(_row); };
      ['income', 'expense'].forEach(function (side) { var cs = (s.cells && s.cells[side]) || {}; Object.keys(cs).forEach(function (cat) { Object.keys(cs[cat]).forEach(function (ent) { Object.keys(cs[cat][ent]).forEach(function (L) { add(side, cat, ent, L); }); }); }); });
      /* -539: and the farmer's own figures (org 'you'). A month he set to 0 holds no cell, so it was never sent, and Planning filled it in again */
      [s.fml || {}, s.notes || {}, (_isFc && s.org) || {}].forEach(function (m) { Object.keys(m).forEach(function (key) { var p = key.split('|'); add(p[0], p[1], p[2], p.slice(3).join('|')); }); });
    });
    return { scen: scen, cells: cells };
  }
  /* Only rows that differ from the server's copy as this device knows it (row memory); everything when it knows none. */
  function _gridChanged(table, rows){ var t = _SRV[table], p = _PRIME[table]; if (!t && !p) return rows; return rows.filter(function (r) { var k = _srvKey(table, r), h = k == null ? null : ((t && t.rows[k]) || (p && p[k])); return !(h && _srvSame(h, r)); }); }   /* -538: p = read just before a catch-up */
  /* -491: whitelist 2 of 3 - the Spreadsheet first, in this order: the scenarios, the cells that changed (through client()'s
     _srvPrep/_srvWatch: an unchanged row keeps its edit time, so another device's newer edit stands), then a KEYED prune of
     the cells this device loaded and the farmer has since cleared (never replace-all: cells have an identity), and only
     then the month totals (budget_months, which the phone reads), the live budget's column sums. */
  async function _gridSave(b, fid){
    var last = budget._grid = { scen: 0, cells: 0, gone: 0 };
    if (!(CAN_BUDGET_CELLS && CAN_BUDGET_SCEN && b.grid && b.grid.scen)) return last;
    var gd = gridToDb(b.grid, fid), keep = {};
    gd.cells.forEach(function (r) { var k = _srvKey('budget_cells', r); if (k != null) keep[k] = 1; });
    var sUp = _gridChanged('budget_scenarios', gd.scen);
    var sOff = sUp.filter(function (r) { return !r.is_live; }), sOn = sUp.filter(function (r) { return r.is_live; });   /* one live a year: clear, then set */
    if (sOff.length) { var g0 = await client().from('budget_scenarios').upsert(sOff, { onConflict: 'farm_id,local_id' }); if (g0.error) throw g0.error; }
    if (sOn.length) { var g1 = await client().from('budget_scenarios').upsert(sOn, { onConflict: 'farm_id,local_id' }); if (g1.error) throw g1.error; }
    last.scen = sUp.length;
    var cUp = _gridChanged('budget_cells', gd.cells);
    for (var ci = 0; ci < cUp.length; ci += 500) {
      var g2 = await client().from('budget_cells').upsert(cUp.slice(ci, ci + 500), { onConflict: 'farm_id,scenario_local_id,period_year,period_month,side,category,ent_code' });
      if (g2.error) throw g2.error;
    }
    last.cells = cUp.length;
    try { Object.keys(b.grid.scen).forEach(function (id) { var x = b.grid.scen[id]; if (x && x.relink) delete x.relink; }); } catch (e) {}   /* -493 */
    /* -539: only the cells of a budget this save has sent: one it left out (no forecast columns known) has not been cleared by anyone */
    var gone = _srvGoneIds('budget_cells', keep, function (r) { return CAN_BUDGET_FC || !/^fc-\d+$/.test(String(r.scenario_local_id)); });
    for (var gi = 0; gone && gi < gone.length; gi += 200) {
      var part = gone.slice(gi, gi + 200), g3 = await client().from('budget_cells').delete().eq('farm_id', fid).in('id', part);
      if (g3.error) throw g3.error;
      _srvForgetRows('budget_cells', 'id', part);
    }
    last.gone = gone ? gone.length : 0;
    return last;
  }
  const budget = {
    // Persist the whole budget object: per-month income/expense targets + settings
    async save(b) {
      if (!b) return;
      var fid = farm.active();
      await _gridSave(b, fid);   /* -491: the Spreadsheet first; budget_months stays the live totals and is written last */
      var rows = [];
      Object.keys(b.monthlyIncome || {}).forEach(function (lbl) {
        var ym = labelToYM(lbl);
        if (ym.month && ym.year) rows.push({ farm_id: fid, period_year: ym.year, period_month: ym.month, side: 'income', amount: Number(b.monthlyIncome[lbl]) || 0 });
      });
      Object.keys(b.monthlyExpenses || {}).forEach(function (lbl) {
        var ym = labelToYM(lbl);
        if (ym.month && ym.year) rows.push({ farm_id: fid, period_year: ym.year, period_month: ym.month, side: 'expense', amount: Number(b.monthlyExpenses[lbl]) || 0 });
      });
      /* -489 F10: only the rows that differ from the server's copy (all of them when it was never loaded here). */
      var seen = _BGT_SEEN || (_BGT_SEEN = { rows: {}, farm: {}, fresh: true });
      var _same = function (a, b) { return a != null && b != null && Math.abs(Number(a) - Number(b)) < 0.005; };
      var send = rows.filter(function (r) { return !_same(seen.rows[_bgtRowKey(r.period_year, r.period_month, r.side)], r.amount); });
      budget._last = { rows: send.length, of: rows.length, farm: [] };   /* read by the harness */
      if (send.length) {
        var r1 = await client().from('budget_months').upsert(send, { onConflict: 'farm_id,period_year,period_month,side' });
        if (r1.error) throw r1.error;
        send.forEach(function (r) { seen.rows[_bgtRowKey(r.period_year, r.period_month, r.side)] = r.amount; });
      }
      var _f = seen.farm, _j = function (v) { try { return JSON.stringify(v == null ? null : v); } catch (e) { return null; } };
      var _pat = JSON.stringify([b.incomePattern || null, b.expensePattern || null, b.currentMonth || null]);
      if (_f.pat === _pat) return _bgtRest(b, fid, seen);
      /* This write moves the farm row's version, which is what every Settings save
         carries to prove it is not stale (-406). Live-tested 16 Sep 2026: writing the
         same three values back still moved it, in both apps. So read the new version
         back and hand it to Settings, or every budget edit sends the next Settings save
         down the refetch-merge-retry path for nothing (-411). */
      var r2 = await _farmPart(fid, {
        budget_income_pattern: b.incomePattern || null,
        budget_expense_pattern: b.expensePattern || null,
        budget_current_month: b.currentMonth || null
      });
      if (r2.error) throw r2.error;
      _f.pat = _pat; budget._last.farm.push('patterns');
      return _bgtRest(b, fid, seen);
    }
  };
  /* -539: spending targets, approved budgets and payments marked paid each sit in one column on the farm, sent whole. Another device
     may have added to it since this one loaded, so it is read first and only this device's changes go on top. `was` = the copy
     being sent, so anything typed meanwhile stays. The base is the budget's own note of the server's
     copy (_BGT_SEEN): the settings' note moves on with every answer about the farm, and the other device's entry then looked like one
     removed here. */
  async function _bgtFarmMerge(fid, col, base, was, now) {
    if (base === undefined && !Object.keys(was || {}).length) return now();   /* a farm just cleared here, with no note of what the server had */
    var fresh; try { base = base == null ? null : JSON.parse(base); } catch (e) { base = null; } try {
      var r = await client().from('farms').select(col).eq('id', fid).single(); if (r.error || !r.data) return now();
      fresh = r.data[col]; if (typeof fresh === 'string') fresh = JSON.parse(fresh); } catch (e) { return now(); }
    if (fresh == null) return now();
    var m = _merge3(base, was, fresh); return _jcopy(_merge3(was, now(), m));
  }
  /* -489 F10: the farm-row columns the budget carries, each in its own statement behind its own probe (as before), and
     each only when it differs from the server's copy. */
  async function _bgtRest(b, fid, seen) {
      var _f = seen.farm, _j = function (v) { try { return JSON.stringify(v == null ? null : v); } catch (e) { return null; } };
      var _last = budget._last || (budget._last = { farm: [] });
      {
      /* Own statements behind own probes: a database without the columns yet still saves
         the month figures rather than losing the whole budget to one missing field. */
      if (CAN_BUDGET_CATTGT && b.catTargets && _f.cat !== _j(b.catTargets)) {
        b.catTargets = await _bgtFarmMerge(fid, 'budget_cat_targets', _f.cat, _jcopy(b.catTargets), function () { return b.catTargets; });   /* -539 */
        var r3 = await _farmPart(fid, { budget_cat_targets: b.catTargets });
        if (r3.error) console.warn('Budgets: category targets not saved - add farms.budget_cat_targets. (' + (r3.error.message || r3.error) + ')');
        else { _f.cat = _j(b.catTargets); _last.farm.push('cat'); }
      }
      if (CAN_PROV_PAID && global.ST && global.ST.provPaid && typeof global.ST.provPaid === 'object' && _f.prov !== _j(global.ST.provPaid)) {
        global.ST.provPaid = await _bgtFarmMerge(fid, 'prov_paid', _f.prov, _jcopy(global.ST.provPaid), function () { return global.ST.provPaid; });   /* -539 */
        var r4 = await _farmPart(fid, { prov_paid: global.ST.provPaid });
        if (r4.error) console.warn('Budgets: provisional payment not saved - add farms.prov_paid. (' + (r4.error.message || r4.error) + ')');
        else { _f.prov = _j(global.ST.provPaid); _last.farm.push('prov'); }
      }
      /* -451 D1: which financial years are locked as the bank copy. */
      if (CAN_BUDGET_LOCK && b.locked && typeof b.locked === 'object' && _f.lock !== _j(b.locked)) {
        b.locked = await _bgtFarmMerge(fid, 'budget_locked', _f.lock, _jcopy(b.locked), function () { return b.locked; });   /* -539 */
        var r5 = await _farmPart(fid, { budget_locked: b.locked });
        if (r5.error) console.warn('Budgets: lock not saved - add farms.budget_locked. (' + (r5.error.message || r5.error) + ')');
        else { _f.lock = _j(b.locked); _last.farm.push('lock'); }
      }
      /* -457: the SARS payments the farmer has marked paid on the Tax home. */
      if (CAN_TAX_PAID && global.ST && global.ST.taxPaid && typeof global.ST.taxPaid === 'object' && _f.tax !== _j(global.ST.taxPaid)) {
        global.ST.taxPaid = await _bgtFarmMerge(fid, 'tax_paid', _f.tax, _jcopy(global.ST.taxPaid), function () { return global.ST.taxPaid; });   /* -539 */
        var r6 = await _farmPart(fid, { tax_paid: global.ST.taxPaid });
        if (r6.error) console.warn('Tax: payments marked paid not saved - add farms.tax_paid. (' + (r6.error.message || r6.error) + ')');
        else { _f.tax = _j(global.ST.taxPaid); _last.farm.push('tax'); }
      }
      return true;
      }
  }
  const recurring = {
    /* The bill keeps the name this device gave it (it was minted and then thrown away),
       so sending it again after a failure updates that row instead of adding a second
       bill (-411). */
    async add(r) {
      await ensureCats();
      const row = {
        farm_id: farm.active(), local_id: (r.id != null && r.id !== '') ? String(r.id) : null,
        name: r.name, type: r.type, amount: Number(r.amt),
        frequency: r.freq, category_id: catToId(r.category || r.cat),
        account_id: r.accountId || null, next_date: r.nextDate || null,
        months: r.months || null
      };
      const q = (row.local_id == null)
        ? client().from('recurring').insert(row)
        : client().from('recurring').upsert(row, { onConflict: 'farm_id,local_id' });
      const { data, error } = await q.select().single();
      if (error) throw error;
      return data;
    },
    async update(id, r) {
      await ensureCats();
      const payload = {
        name: r.name, type: r.type, amount: Number(r.amt),
        frequency: r.freq, category_id: catToId(r.category || r.cat),
        account_id: r.accountId || null, next_date: r.nextDate || null,
        months: r.months || null
      };
      /* By the device's own name where there is one, so an edit works on a bill whose
         first write never reached the server. */
      if (r && r.id != null && r.id !== '' && farm.active()) {
        const u = await client().from('recurring').update(payload)
          .eq('farm_id', farm.active()).eq('local_id', String(r.id)).select();
        if (u.error) throw u.error;
        if ((u.data || []).length) return u.data[0];
      }
      if (!id) return;
      const { data, error } = await client().from('recurring').update(payload).eq('id', id).select().single();
      if (error) throw error;
      return data;
    },
    async remove(id, localId) {
      if (localId != null && localId !== '' && farm.active()) {
        const d = await client().from('recurring').delete()
          .eq('farm_id', farm.active()).eq('local_id', String(localId));
        if (d.error) throw d.error;
        if (!id) return true;
      }
      if (!id) return true;
      const { error } = await client().from('recurring').delete().eq('id', id);
      if (error) throw error;
      return true;
    }
  };

  // ---- ASSETS --------------------------------------------------------------
  /* -488: the facts the building and solar rules turn on, one jsonb (assets.tax_facts). */
  var _TF_KEYS = ['s13Units','s13SelfCont','s13LowCost','s13Solely','renewKind','renewNew','renewBatt','vehUse','vehPct','renewPick'];   /* -507 Q1, -508 C1, B6: the same jsonb, no new column */
  function _assetTaxFacts(a){ var o={}, any=false; _TF_KEYS.forEach(function(k){ if(a[k]!=null && a[k]!==''){ o[k]=a[k]; any=true; } }); return any ? o : null; }
  function _assetTaxFactsRead(a, o){ _TF_KEYS.forEach(function(k){ if(o[k]!=null) a[k]=o[k]; }); }
  function assetToDb(a) {
    const row = {
      /* The device's own number for this asset, written down so it survives the round
         trip. Without it an asset had no name of its own until the server answered: a
         write that failed could never be sent again, and the numbers were dealt out
         fresh on every load - which is how a payment came to point at the wrong machine
         (proved 16 Sep 2026, fixed in -411). */
      local_id: (a.id != null && a.id !== '') ? String(a.id) : null,
      name: a.name, category: a.cat || null, subtype: a.subtype || null,
      purchase_date: a.date || null, price: Number(a.price) || 0,
      depr_type: a.deprType || null,
      life_years: (a.life != null && a.life !== '') ? parseInt(a.life, 10) : null,
      notes: a.notes || null,
      financed: !!a.financed, lender: a.lender || null,
      outstanding: (a.outstanding != null && a.outstanding !== '') ? Number(a.outstanding) : null,
      instalment: (a.instalment != null && a.instalment !== '') ? Number(a.instalment) : null,
      rate: (a.rate != null && a.rate !== '') ? Number(a.rate) : null,
      insured_value: (a.insuredValue != null && a.insuredValue !== '') ? Number(a.insuredValue) : null,
      insurer: a.insurer || null, renewal_date: a.renewalDate || null,
      // Persist doc METADATA + Storage path only — never the base64 blob.
      docs: (a.docs && a.docs.length) ? a.docs.map(function(d){ return { id:d.id||null, name:d.name||null, kind:d.kind||null, url:d.url||'' }; }) : null
    };
    /* The farmer's "there is no payment for this in my books". Without it syncing, the
       reconcile panel re-asks on every other device — and a question that comes back
       after you answered it is how a panel earns being ignored. */
    if (CAN_ASSET_NOPAY) row.no_payment = !!a._noPayment;
    /* Written even when the asset is NOT disposed — the nulls are what clear a disposal
       the farmer has undone. Sending them only when set would leave a sale recorded on
       every other device forever. */
    /* -488 (tax research): worker housing (s13sex) and solar (s12BA / s12B) facts. Written null when there are none. */
    if (CAN_ASSET_TAXFACTS) row.tax_facts = _assetTaxFacts(a);
    if (CAN_ASSET_DISPOSAL) {
      row.disposal_date     = a.disposalDate || null;
      row.disposal_proceeds = (a.disposalProceeds != null && a.disposalProceeds !== '') ? Number(a.disposalProceeds) : null;
      row.disposal_reason   = a.disposalReason || null;
    }
    return row;
  }
  function assetToApp(r) {
    var a = {
      _aiId: r.id, name: r.name, cat: r.category, subtype: r.subtype || '',
      date: r.purchase_date || '', price: Number(r.price) || 0,
      deprType: r.depr_type || 'none', life: (r.life_years != null ? r.life_years : 0),
      notes: r.notes || '', docs: r.docs || []
    };
    a.financed = !!r.financed;
    if (r.financed) { a.lender = r.lender || ''; a.outstanding = Number(r.outstanding) || 0; a.instalment = Number(r.instalment) || 0; a.rate = Number(r.rate) || 0; }
    if (r.insured_value != null) a.insuredValue = Number(r.insured_value);
    if (r.insurer) a.insurer = r.insurer;
    if (r.renewal_date) a.renewalDate = r.renewal_date;
    if (r.no_payment === true) a._noPayment = true;      // only when true, as above
    if (r.tax_facts && typeof r.tax_facts === 'object') _assetTaxFactsRead(a, r.tax_facts);   /* -488 */
    if (r.disposal_date) {
      a.disposalDate     = r.disposal_date;
      a.disposalProceeds = Number(r.disposal_proceeds) || 0;
      a.disposalReason   = r.disposal_reason || 'sold';
    }
    /* Keep the number the device that registered it gave it. Rows written before the
       column existed have none; hydrate numbers those, and only those. */
    if (r.local_id != null && r.local_id !== '') { var _ln = Number(r.local_id); if (_ln === _ln) a.id = _ln; }
    return a;
  }
  /* Every write is keyed on the farm's own number for the asset, so the save queue can
     send the same one twice without registering a second tractor. The server's id is
     still honoured when it is all the caller has (rows from before the column). */
  const asset = {
    async add(a) {
      const row = Object.assign({ farm_id: farm.active() }, assetToDb(a));
      const q = (row.local_id == null)
        ? client().from('assets').insert(row)
        : client().from('assets').upsert(row, { onConflict: 'farm_id,local_id' });
      const { data, error } = await q.select().single();
      if (error) throw error;
      return data;
    },
    async update(id, a) {
      const row = assetToDb(a);
      if (row.local_id != null) {
        const { data, error } = await client().from('assets')
          .upsert(Object.assign({ farm_id: farm.active() }, row), { onConflict: 'farm_id,local_id' })
          .select().single();
        if (error) throw error;
        return data || true;
      }
      if (!id) return;
      const { error } = await client().from('assets').update(row).eq('id', id);
      if (error) throw error;
      return true;
    },
    async remove(id, localId) {
      var q = client().from('assets').delete();
      if (id) q = q.eq('id', id);
      else if (localId != null && localId !== '' && farm.active()) q = q.eq('farm_id', farm.active()).eq('local_id', String(localId));
      else return;
      const { error } = await q;
      if (error) throw error;
      return true;
    }
  };

  // ---- LOANS & DEBT --------------------------------------------------------
  // Loans/overdrafts/co-op accounts use their own stable string ids ('comb',
  // 'ln3', 'od1', 'oc1') so we key DB rows on that and sync the whole set.
  function loanToDb(l, extra) {
    extra = extra || {};
    return { local_id: l.id, icon: l.icon || null, name: l.name || null, lender: l.lender || null,
      type: l.type || null, borrowed: Number(l.borrowed) || 0, balance: Number(l.balance) || 0,
      rate: Number(l.rate) || 0, payment: Number(l.payment) || 0, next_label: l.next || null,
      funds_for: l.fundsFor || null, archived: !!l.archived,
      asset_id: extra.assetUuid || null,
      confirmed_off: (extra.confOff != null) ? Number(extra.confOff) : null,
      confirmed_month: extra.confMonth || null,
      ...(CAN_LOAN_START ? { start_ym: (l.startYM && /^\d{4}-\d{2}$/.test(l.startYM)) ? l.startYM : null } : {}) };   /* -526 SA-022 */
  }
  function loanFromDb(r) {
    var m = { id: r.local_id, icon: r.icon || '\uD83C\uDFE6', name: r.name || '', lender: r.lender || '',
      type: r.type || 'Loan', assetId: null, borrowed: Number(r.borrowed) || 0, balance: Number(r.balance) || 0,
      rate: Number(r.rate) || 0, payment: Number(r.payment) || 0, next: r.next_label || 'next month',
      fundsFor: r.funds_for || undefined };
    if (r.asset_id) m._assetUuid = r.asset_id;          // resolved to a local id after assets load
    if (r.confirmed_off != null) m._confOff = Number(r.confirmed_off);
    if (r.confirmed_month) m._confMonth = r.confirmed_month;
    if (r.start_ym && /^\d{4}-\d{2}$/.test(r.start_ym)) m.startYM = r.start_ym;   /* -526 SA-022 */
    return m;
  }
  function odToDb(o) {
    return { local_id: o.id, icon: o.icon || null, name: o.name || null, lender: o.lender || null,
      credit_limit: Number(o.limit) || 0, used: Number(o.used) || 0, rate_mode: o.rateMode || 'prime',
      prime: Number(o.prime) || 0, margin: Number(o.margin) || 0, flat_rate: Number(o.flatRate) || 0,
      funds_for: o.fundsFor || null, archived: !!o.archived };
  }
  function odFromDb(r) {
    return { id: r.local_id, icon: r.icon || '\uD83C\uDFE6', name: r.name || '', lender: r.lender || '',
      limit: Number(r.credit_limit) || 0, used: Number(r.used) || 0, rateMode: r.rate_mode || 'prime',
      prime: Number(r.prime) || 0, margin: Number(r.margin) || 0, flatRate: Number(r.flat_rate) || 0,
      fundsFor: r.funds_for || undefined };
  }
  function coopToDb(o) { var row = _coopToDbBase(o); if (CAN_COOP_TERMS) row.terms = (o.terms && typeof o.terms === 'object') ? o.terms : null; return row; }   /* -495 */
  function _coopToDbBase(o) {
    return { local_id: o.id, icon: o.icon || null, name: o.name || null, coop: o.coop || null,
      lender: o.lender || null, credit_limit: Number(o.limit) || 0, used: Number(o.used) || 0,
      rate_mode: o.rateMode || 'prime', prime: Number(o.prime) || 0, margin: Number(o.margin) || 0,
      flat_rate: Number(o.flatRate) || 0, funds_for: o.fundsFor || null, archived: !!o.archived };
  }
  function coopFromDb(r) { var m = _coopFromDbBase(r); var t = _bmbJ(r.terms); if (t && Object.keys(t).length) m.terms = t; return m; }   /* -495 */
  function _coopFromDbBase(r) {
    return { id: r.local_id, icon: r.icon || '\uD83C\uDF3E', name: r.name || '', coop: r.coop || '',
      lender: r.lender || r.coop || '', limit: Number(r.credit_limit) || 0, used: Number(r.used) || 0,
      rateMode: r.rate_mode || 'prime', prime: Number(r.prime) || 0, margin: Number(r.margin) || 0,
      flatRate: Number(r.flat_rate) || 0, fundsFor: r.funds_for || undefined };
  }
  var _loanSnap = null;
  const loans = {
    // Upsert the whole loan/overdraft/co-op set. No-ops when nothing changed.
    async saveAll(st) {
      if (!st) return;
      const fid = farm.active(); if (!fid) return;
      const snap = JSON.stringify({ l: st.loans, o: st.overdrafts, c: st.coopAccounts, a: st.archived, cf: st.confirmed });
      if (snap === _loanSnap) return;
      const lList = (st.loans || []).slice();
      const oList = (st.overdrafts || []).slice();
      const cList = (st.coopAccounts || []).slice();
      (st.archived || []).forEach(function (it) {
        var k = it._kind || 'loan';
        if (k === 'overdraft') oList.push(it);
        else if (k === 'coop') cList.push(it);
        else lList.push(it);
      });
      function _assetUuidFor(localId) {
        try { var arr = (global.ST_ASSETS && global.ST_ASSETS.assets) || [];
          for (var i = 0; i < arr.length; i++) { if (String(arr[i].id) === String(localId)) return arr[i]._aiId || null; }
        } catch (e) {} return null;
      }
      var conf = (st.confirmed && st.confirmed.paid) ? st.confirmed : null;
      const lRows = lList.map(function (l) {
        var extra = {
          assetUuid: (l.assetId != null) ? _assetUuidFor(l.assetId) : null,
          confOff:   (conf && conf.paid[l.id] != null) ? conf.paid[l.id] : null,
          confMonth: (conf && conf.paid[l.id] != null) ? conf.month : null
        };
        return Object.assign({ farm_id: fid }, loanToDb(l, extra));
      });
      const oRows = oList.map(function (o) { return Object.assign({ farm_id: fid }, odToDb(o)); });
      const cRows = cList.map(function (o) { return Object.assign({ farm_id: fid }, coopToDb(o)); });
      /* -530: only the rows that differ from the server's copy (none at all when only another set changed) */
      const lSend = _gridChanged('loans', lRows), oSend = _gridChanged('overdrafts', oRows), cSend = _gridChanged('coop_accounts', cRows);
      if (lSend.length) { const e = (await client().from('loans').upsert(lSend, { onConflict: 'farm_id,local_id' })).error; if (e) throw e; _srvWrote('loans', lSend); }
      if (oSend.length) { const e = (await client().from('overdrafts').upsert(oSend, { onConflict: 'farm_id,local_id' })).error; if (e) throw e; _srvWrote('overdrafts', oSend); }
      if (cSend.length) { const e = (await client().from('coop_accounts').upsert(cSend, { onConflict: 'farm_id,local_id' })).error; if (e) throw e; _srvWrote('coop_accounts', cSend); }
      _loanSnap = snap;
      return true;
    },
    async remove(kind, localId) {
      const fid = farm.active(); if (!fid || !localId) return;
      const table = kind === 'overdrafts' ? 'overdrafts' : (kind === 'coop_accounts' ? 'coop_accounts' : 'loans');
      const e = (await client().from(table).delete().eq('farm_id', fid).eq('local_id', localId)).error;
      if (e) throw e;
      _srvForgetRows(table, 'local_id', [String(localId)]);   /* -538: an undone delete has to go up again */
      _loanSnap = null;
      return true;
    }
  };

  // ---- CO-OP SETTLEMENTS ---------------------------------------------------
  // Sidecar to transactions: stores what the co-op kept per delivery so the
  // "What your co-op kept" card survives reload. The income txn + any account
  // paydown are persisted separately (txn.addMany / loans.saveAll via renderLoans).
  function isoToDisp(s){
    if(!s) return '';
    var m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if(!m) return String(s);
    return parseInt(m[3],10) + ' ' + MON_ABBR[parseInt(m[2],10)] + ' ' + m[1];
  }
  function csToDb(s, farmId){
    return {
      farm_id:     farmId,
      settle_date: toISO(s.date),
      coop:        s.coop || null,
      commodity:   s.commodity || null,
      tons:        (s.tons   != null) ? Number(s.tons)   : null,
      gross:       (s.gross  != null) ? Number(s.gross)  : null,
      net:         (s.net    != null) ? Number(s.net)    : null,
      ded:         (s.ded    != null) ? Number(s.ded)    : null,
      ded_items:   s.dedItems || null,
      paid:        (s.paid   != null) ? Number(s.paid)   : null,
      to_bank:     (s.toBank != null) ? Number(s.toBank) : null,
      batch:       s.batch || null
    };
  }
  function csFromDb(r){
    return {
      id:        r.id,
      date:      isoToDisp(r.settle_date),
      coop:      r.coop || '',
      commodity: r.commodity || 'Delivery',
      tons:      Number(r.tons)  || 0,
      gross:     Number(r.gross) || 0,
      net:       Number(r.net)   || 0,
      ded:       Number(r.ded)   || 0,
      dedItems:  r.ded_items || {},
      paid:      Number(r.paid)    || 0,
      toBank:    Number(r.to_bank) || 0,
      batch:     r.batch || undefined
    };
  }
  load.coopSettlements = async function(farmId){
    farmId = farmId || farm.active();
    const { data, error } = await selectAll(() => client()
      .from('coop_settlements').select('*').eq('farm_id', farmId)
      .order('created_at', { ascending: false }));
    if (error) throw error;
    return (data || []).map(csFromDb);
  };
  const coopSettlement = {
    /* An import's rows all carry the same batch, so a replay clears that batch and
       writes it again: the same import sent twice can never double a delivery (-411).
       Rows with no batch are inserted as before. */
    async addMany(list){
      if(!list || !list.length) return [];
      const farmId = farm.active();
      const rows = list.map(function(s){ return csToDb(s, farmId); });
      const seen = {}, batches = [];
      rows.forEach(function(r){ if(r.batch && !seen[r.batch]){ seen[r.batch] = 1; batches.push(r.batch); } });
      for (var bi = 0; bi < batches.length; bi++) {
        const d = await client().from('coop_settlements').delete()
          .eq('farm_id', farmId).eq('batch', batches[bi]);
        if (d.error) throw d.error;
      }
      const { data, error } = await client()
        .from('coop_settlements').insert(rows).select();
      if (error) throw error;
      return (data || []).map(csFromDb);
    },
    async removeByBatch(batch){
      const fid = farm.active(); if(!fid || !batch) return;
      const { error } = await client()
        .from('coop_settlements').delete().eq('farm_id', fid).eq('batch', batch);
      if (error) throw error;
      return true;
    }
  };

  // ---- LIVESTOCK (camps, herds, herd_classes, benchmarks) — 3a-i ----------
  // ST_LS is the source of truth; DB is mirrored to it. Herd ids stay as
  // local_id text so 'ls:<id>' enterprise tags keep resolving. Classes and
  // benchmarks live in their own queryable tables (D1/D3). Camps/herds use
  // upsert + explicit remove (a flaky load must never delete farm data);
  // classes/benchmarks are pruned to mirror edits-in-place.
  function _numIf(s){ var n=parseInt(s,10); return (String(n)===String(s))?n:s; }
  function _inList(keep){ return '('+keep.map(function(k){return '"'+String(k).replace(/"/g,'')+'"';}).join(',')+')'; }
  function campToDb(c,fid){ return { farm_id:fid, local_id:String(c.id), name:c.name||null, ha:(c.ha!=null&&c.ha!=='')?Number(c.ha):null, since:c.since||null, notes:c.notes||null }; }
  function campFromDb(r){ return { id:r.local_id, name:r.name||'', ha:(r.ha!=null)?Number(r.ha):0, since:r.since||'', notes:r.notes||'' }; }
  function herdToDb(h,fid){ var row=_herdToDbBase(h,fid); if(CAN_HERD_PLAN) row.plan=_herdPlanOut(h); return row; }   /* -495 */
  function _herdToDbBase(h,fid){ return { farm_id:fid, local_id:String(h.id), type:h.type||null, name:h.name||null, breed:h.breed||null,
    camp:h.camp||null, camp_id:h.campId||null, track:!!h.track, planned:!!h.planned, qty:(h.qty!=null)?parseInt(h.qty,10):0,
    buy:(h.buy!=null&&h.buy!=='')?Number(h.buy):null, feed:(h.feed!=null&&h.feed!=='')?Number(h.feed):null,
    vet:(h.vet!=null&&h.vet!=='')?Number(h.vet):null, sell:(h.sell!=null&&h.sell!=='')?Number(h.sell):null,
    months:(h.months!=null&&h.months!=='')?parseInt(h.months,10):null, notes:h.notes||null,
    ages:h.ages||null, removed:(h.removed!=null)?!!h.removed:null,
    in_planning:(h.inPlanning!=null)?!!h.inPlanning:null, plan_head:(h.planHead!=null)?parseInt(h.planHead,10):null,
    plan_month:h.planMonth||null, plan_classes:(h.planClasses&&h.planClasses.length)?h.planClasses:null }; }
  function herdFromDb(r){ var h={ id:_numIf(r.local_id), type:r.type||'', name:r.name||'', qty:Number(r.qty)||0,
    buy:Number(r.buy)||0, feed:Number(r.feed)||0, vet:Number(r.vet)||0, sell:Number(r.sell)||0,
    months:(r.months!=null)?Number(r.months):0, notes:r.notes||'', camp:r.camp||'', campId:r.camp_id||'', track:!!r.track };
    if(r.planned) h.planned=true; if(r.breed) h.breed=r.breed;
    if(r.ages){ try{ h.ages=(typeof r.ages==='string'?JSON.parse(r.ages):r.ages); }catch(e){} }
    if(r.removed) h.removed=true;
    if(r.in_planning) h.inPlanning=true;
    if(r.plan_head!=null) h.planHead=Number(r.plan_head);
    if(r.plan_month) h.planMonth=r.plan_month;
    if(r.plan_classes){ try{ h.planClasses=(typeof r.plan_classes==='string'?JSON.parse(r.plan_classes):r.plan_classes); }catch(e){} }
    if(r.plan!=null) _herdPlanIn(h, r.plan);   /* -495 */
    return h; }
  function classRows(h,fid){ return (h.classes||[]).map(function(c){ return { farm_id:fid, herd_local_id:String(h.id), class_key:c.k, count:(c.n!=null)?parseInt(c.n,10):0, class_value:(c.v!=null)?Number(c.v):0 }; }); }
  // 3a-ii — moves / treatments / animals (set-sync, append-only) + health (per-row)
  function moveToDb(m,fid){ return { farm_id:fid, local_id:String(m.id), herd_local_id:(m.herd!=null)?String(m.herd):null, reason:m.reason||null, qty:(m.qty!=null)?parseInt(m.qty,10):null, move_date:m.date||null, note:m.note||null, money:(m.money!=null)?Number(m.money):null, cls:m.cls||null, to_cls:m.toCls||null, leaving:(m.leaving!=null)?!!m.leaving:null, from_place:m.fromPlace||null, to_place:m.toPlace||null, transporter:m.transporter||null, veh_reg:m.vehReg||null, veh_make:m.vehMake||null }; }
  /* `leaving` is THREE-STATE and both directions must keep it that way: absent means
     nobody was ever asked, false means the farmer said the stock stays, true means it
     left. This read dropped false until 12 Sep 2026 — the desktop never writes false,
     only the phone's "No, it stays" does, so a phone answer came back as undefined and
     the next desktop save wrote null over it, destroying the answer in the database
     rather than only on screen. moveToDb has always preserved all three. */
  function moveFromDb(r){ var m={ id:r.local_id, herd:_numIf(r.herd_local_id), reason:r.reason||'', qty:Number(r.qty)||0, date:r.move_date||'', note:r.note||'', money:Number(r.money)||0 }; if(r.cls) m.cls=r.cls; if(r.to_cls) m.toCls=r.to_cls; if(r.leaving!=null) m.leaving=!!r.leaving; if(r.from_place) m.fromPlace=r.from_place; if(r.to_place) m.toPlace=r.to_place; if(r.transporter) m.transporter=r.transporter; if(r.veh_reg) m.vehReg=r.veh_reg; if(r.veh_make) m.vehMake=r.veh_make; return m; }
  /* -467: the four correction columns. A live row carries only its history; removed_at goes
     up ONLY on a removed row. Sent as null from a live row it un-removed an entry that
     another tab had removed - a stale tab resurrected it on its next save. */
  function _fixCols(row, x){
    row.changes = Array.isArray(x.changes) ? x.changes : [];   /* NOT NULL on the server: never send null */
    if(x.removed){ row.removed_at=x.removed.at||null; row.removed_reason=x.removed.reason||null; row.removed_by=x.removed.by||null; }
    return row; }
  function _fixRead(o, r){
    if(r.removed_at) o.removed={at:r.removed_at, reason:r.removed_reason||'', by:r.removed_by||''};
    if(Array.isArray(r.changes) && r.changes.length) o.changes=r.changes;
    return o; }
  /* Upserts live rows and removed rows apart: one PostgREST batch has one set of columns. */
  async function _upsertSplit(table, rows){
    rows=_srvChanged(table, rows);   /* -538: only what changed here */
    await _sendRows(table, rows.filter(function(r){ return !('removed_at' in r); }));
    await _sendRows(table, rows.filter(function(r){ return ('removed_at' in r); }));
  }
  function treatToDb(t,fid){ var row = { farm_id:fid, local_id:String(t.id), herd_local_id:(t.herd!=null)?String(t.herd):null, kind:t.kind||null, product:t.product||null, reg:t.reg||null, act:t.act||null, abx:(t.abx!=null)?!!t.abx:null, target:t.target||null, head:(t.head!=null)?parseInt(t.head,10):null, tags:t.tags||[], dose:t.dose||null, route:t.route||null, reason:t.reason||null, batch:t.batch||null, expiry:t.expiry||null, rx:t.rx||null, treat_date:t.date||null, by_who:t.by||null, cost:(t.cost!=null)?Number(t.cost):null, meat:(t.meat!=null)?parseInt(t.meat,10):null, milk:(t.milk!=null)?parseInt(t.milk,10):null }; if(CAN_TREAT_FIX) _fixCols(row,t); return row; }
  function treatFromDb(r){ var t={ id:r.local_id, herd:_numIf(r.herd_local_id), kind:r.kind||'', product:r.product||'', reg:r.reg||'', act:r.act||'', target:r.target||'', head:Number(r.head)||0, tags:r.tags||[], dose:r.dose||'', route:r.route||'', reason:r.reason||'', batch:r.batch||'', expiry:r.expiry||'', date:r.treat_date||'', by:r.by_who||'', cost:Number(r.cost)||0, meat:Number(r.meat)||0, milk:Number(r.milk)||0 }; /* abx is three-state like leaving: the phone's "No" is false, and reading only true turned it into unknown on the next livestock save. */ if(r.abx!=null) t.abx=!!r.abx; if(r.rx) t.rx=r.rx; return _fixRead(t, r); }
  function animalToDb(a,fid){ return { farm_id:fid, local_id:String(a.id), herd_local_id:(a.herd!=null)?String(a.herd):null, tag:a.tag||null, name:a.name||null, sex:a.sex||null, breed:a.breed||null, cls:a.cls||null, dob:a.dob||null, dam:a.dam||null, sire:a.sire||null, repro:(a.repro&&a.repro.length)?a.repro:null, status:a.status||null, due_approx:a.dueApprox||null, parity:a.parity||null, weight:(a.weight!=null?a.weight:null) }; }
  function animalFromDb(r){ var a={ id:r.local_id, herd:_numIf(r.herd_local_id), tag:r.tag||'', sex:r.sex||'' }; if(r.name) a.name=r.name; if(r.breed) a.breed=r.breed; if(r.cls) a.cls=r.cls; if(r.dob) a.dob=r.dob; if(r.dam) a.dam=r.dam; if(r.sire) a.sire=r.sire; if(r.repro){ try{ a.repro=(typeof r.repro==='string'?JSON.parse(r.repro):r.repro); }catch(e){} } if(r.status) a.status=r.status; if(r.due_approx) a.dueApprox=r.due_approx; if(r.parity) a.parity=r.parity; if(r.weight!=null) a.weight=r.weight; return a; }
  function healthToDb(h,fid){ return { farm_id:fid, local_id:h.id?String(h.id):null, health_date:h.date||null, type:h.type||null, event:h.event||null, count:(h.count!=null)?parseInt(h.count,10):null, descr:h.desc||null, cost:(h.cost!=null)?Number(h.cost):null, supplier:h.supplier||null }; }
  /* local_id rides back out again: without it a health record has no identity, and a
     background merge cannot tell one this device already holds from one the phone
     just wrote. healthToDb has always sent it. */
  function healthFromDb(r){ var h={ date:r.health_date||'', type:r.type||'', event:r.event||'', count:Number(r.count)||0, desc:r.descr||'', cost:Number(r.cost)||0, supplier:r.supplier||'' }; if(r.local_id!=null) h.id=r.local_id; return h; }
  // Breeding & calving (reproduction). Table livestock_breedings — see livestock_breeding_schema.sql.
  function breedingToDb(b,fid){ return { farm_id:fid, local_id:String(b.id), herd_local_id:(b.herd!=null)?String(b.herd):null, season:b.season||null, sire:b.sire||null, females:(b.females!=null)?parseInt(b.females,10):null, start_date:b.start||null, end_date:b.end||null, gestation:(b.gestation!=null)?parseInt(b.gestation,10):null, pd_date:b.pdDate||null, in_calf:(b.inCalf!=null)?parseInt(b.inCalf,10):null, empty:(b.empty!=null)?parseInt(b.empty,10):null, born:(b.born!=null)?parseInt(b.born,10):null, stillborn:(b.stillborn!=null)?parseInt(b.stillborn,10):null, weaned:(b.weaned!=null)?parseInt(b.weaned,10):null, wean_weight:(b.weanWeight!=null)?Number(b.weanWeight):null, wean_date:b.weanDate||null, status:b.status||null }; }
  function breedingFromDb(r){ var b={ id:r.local_id, herd:_numIf(r.herd_local_id), season:r.season||'', sire:r.sire||'', females:(r.females!=null)?Number(r.females):null, start:r.start_date||'', end:r.end_date||'', gestation:Number(r.gestation)||283, pdDate:r.pd_date||'', inCalf:(r.in_calf!=null)?Number(r.in_calf):null, empty:(r.empty!=null)?Number(r.empty):null, born:Number(r.born)||0, stillborn:Number(r.stillborn)||0, weaned:(r.weaned!=null)?Number(r.weaned):0, status:r.status||'breeding' }; if(r.wean_weight!=null) b.weanWeight=Number(r.wean_weight); if(r.wean_date) b.weanDate=r.wean_date; return b; }

  /* Counts moves this device had not seen into a herd it holds. Shared by the load and (-538) by a save. */
  function _lsFold(h, p, inLoad){
      var stored=Number(h.qty)||0, derived=Math.max(0, stored+p.delta);
      if(derived===stored) return null;
      var was=_lsCountOf(h);
      h.qty=derived;
      if(h.classes){
        Object.keys(p.cls).forEach(function(k){
          var d=p.cls[k]; if(!d) return;
          var c=null;
          for(var i=0;i<h.classes.length;i++){ if(String(h.classes[i].k)===k){ c=h.classes[i]; break; } }
          if(!c){ if(d<=0) return; c={k:k,n:0,v:Number(h.sell)||0}; h.classes.push(c); }
          c.n=Math.max(0,(Number(c.n)||0)+d);
        });
      }
      _lsCounted(h, was, inLoad);
      return { herd:h.id, name:h.name||'', type:h.type||'', stored:stored, derived:derived, moves:p.n };
  }
  /* -538: counting another device's move into a herd is not an edit made here. The remembered row moves by the same number of head, so
     the herd is not sent for it, and a save made for another reason still asks for the moves recorded since. When such a herd IS sent,
     its whole class split goes with it (_lsFolded), because the server's class counts do not hold the move yet. */
  var _lsFolded=Object.create(null), _lsFoldNew=null;   /* -539: _lsFoldNew belongs to a load not laid yet, like _SRV_NEW */
  function _lsCountOf(h){ var o={ qty:Number(h.qty)||0, cls:{} }; (h.classes||[]).forEach(function(c){ o.cls[String(c.k)]=Number(c.n)||0; }); return o; }
  function _lsCounted(h, was, inLoad){
    var mem=function(t){ var m=(inLoad && _SRV_NEW[t]) || _SRV[t]; return m && m.rows; };
    var fid=farm.active(), id=String(h.id), H=mem('herds'), k=_srvKey('herds',{farm_id:fid,local_id:id}), m=H && k!=null && H[k]; if(!m || !was) return;
    var now=_lsCountOf(h); H[k]=Object.assign({}, m, { qty:Math.max(0,(Number(m.qty)||0)+now.qty-was.qty) });
    var C=mem('herd_classes'); if(C) Object.keys(now.cls).forEach(function(c){ var ck=_srvKey('herd_classes',{farm_id:fid,herd_local_id:id,class_key:c}), d=now.cls[c]-(was.cls[c]||0);
      if(d && C[ck]) C[ck]=Object.assign({}, C[ck], { count:Math.max(0,(Number(C[ck].count)||0)+d) }); });
    ((inLoad && _lsFoldNew) || _lsFolded)[fid+'|'+id]=1;
  }
  /* -538: the phone recorded a birth or a sale while this page was open. Saving that herd from here would stamp it as edited after the
     move, and the next load would take the move as already counted. So read the moves made since this device last saw the herd and count
     them in first. A herd whose count was typed over by hand is left as typed: that is the farmer's own count. */
  async function _lsCatchMoves(stls, hrows, newMoves, fid){
    var held=(_SRV.herds && _SRV.herds.rows) || _PRIME.herds || {}, ask=[], since=null;   /* _PRIME: a catch-up save, before anything has loaded */
    hrows.forEach(function(r){ var m=held[_srvKey('herds',r)]; if(!m || !m.updated_at || !(newMoves[r.local_id] || (Number(m.qty)||0)===(Number(r.qty)||0))) return; ask.push(m); if(!since || m.updated_at<since) since=m.updated_at; });
    if(!ask.length) return false;
    try{
      const q=await selectAll(function(){ return client().from('livestock_moves').select('*').eq('farm_id',fid).in('herd_local_id',ask.map(function(m){ return m.local_id; })).gt('created_at',since).order('created_at'); });
      if(q.error || !q.data || !q.data.length) return false;
      var mine=Object.create(null); (stls.moves||[]).forEach(function(m){ if(m) mine[String(m.id)]=1; });
      var seen=(_SRV.livestock_moves && _SRV.livestock_moves.rows) || {}, fresh=q.data.filter(function(r){ return !mine[r.local_id] && !(_srvKey('livestock_moves',r) in seen); });
      if(!fresh.length) return false;
      var pend=_lsPendingMoves(ask, fresh), any=false;
      (stls.herd||[]).forEach(function(h){ var p=pend[String(h.id)]; if(!p || !p.delta) return; var f=_lsFold(h,p); if(f){ any=true; stls._stockRecon=(stls._stockRecon||[]).concat([f]); } });
      stls.moves=fresh.map(moveFromDb).reverse().concat(stls.moves||[]); _srvWrote('livestock_moves', fresh); try{ if(global.aiSeenAdd) global.aiSeenAdd('livestock_moves', fresh.map(function(r){ return r.local_id; })); }catch(_e){}
      return any;
    }catch(e){ return false; }
  }
  /* opt.peek: a background look (aiRepullShared) that lays nothing over the herds, so it must not move the memory they are compared with */
  load.livestock = async function(farmId, opt){
    farmId = farmId || farm.active(); var peek=!!(opt && opt.peek);
    /* -490 (B9 item 4): breeding is read with the rest, not after it (it was a second round trip). Still
       resilient: a project without the table loads everything else. */
    const bdP = selectAll(() => client().from('livestock_breedings').select('*').eq('farm_id',farmId).order('created_at')).catch(function(){ return null; });
    const [cp,hd,hc,bm,mv,tr,an,he] = await Promise.all([
      selectAll(() => client().from('livestock_camps').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('herds').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('herd_classes').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('livestock_benchmarks').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('livestock_moves').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('livestock_treatments').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('animals').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('livestock_health').select('*').eq('farm_id',farmId).order('created_at',{ascending:false}))
    ]);
    for(const r of [cp,hd,hc,bm,mv,tr,an,he]) if(r.error) throw r.error;
    if(!peek){ _srvNote('livestock_camps', cp.data); _srvNote('herds', hd.data);
      _srvNote('herd_classes', hc.data);       _srvNote('livestock_benchmarks', bm.data);
      _srvNote('animals', an.data);            _lsFoldNew=Object.create(null); }
    _srvSeenNew('livestock_moves', mv.data, peek); _srvSeenNew('livestock_treatments', tr.data, peek); _srvSeenNew('livestock_health', he.data, peek);
    var byHerd={};
    (hc.data||[]).forEach(function(r){ (byHerd[r.herd_local_id]=byHerd[r.herd_local_id]||[]).push({k:r.class_key,n:Number(r.count)||0,v:Number(r.class_value)||0}); });
    var herds=(hd.data||[]).map(function(r){ var h=herdFromDb(r); var cs=byHerd[r.local_id]; if(cs&&cs.length) h.classes=cs; return h; });
    if(!peek && CAN_HERD_PLAN && _migOnce('bmbpay_herds')) _bmbPushNote('livestock', _bmbCarry(herds, global.ST_LS && global.ST_LS.herd, function(x){ return String(x.id); }, 'herd'));   /* -495: once */
    var benchmarks={}; (bm.data||[]).forEach(function(r){ benchmarks[r.bench_key]=Number(r.bench_value); });
    /* Moves recorded since this herd's counts were last written - from the phone at
       a gate, or from another desktop. Fold them in so the number on screen is the
       number the ledger supports, and hand back what changed so the farmer is told
       rather than quietly shown a different figure. */
    var _lsPend=_lsPendingMoves(hd.data, mv.data), _lsRecon=[];
    herds.forEach(function(h){
      var p=_lsPend[String(h.id)];
      if(peek || !p || !p.delta) return;
      var _f=_lsFold(h,p,true); if(_f) _lsRecon.push(_f);
    });
    // Breeding — queried separately & resiliently: a farm whose Supabase hasn't run the
    // livestock_breeding migration must still load all its other livestock data.
    var breedings=[];
    try{ var bd=await bdP; if(bd && !bd.error){ if(!peek) _srvNote('livestock_breedings', bd.data); breedings=(bd.data||[]).map(breedingFromDb); } }
    catch(e){ /* table not migrated yet — ignore */ }
    return { camps:(cp.data||[]).map(campFromDb), herds:herds, benchmarks:benchmarks,
             moves:(mv.data||[]).map(moveFromDb),
             /* A removed treatment is held apart, so every hold, total and register that reads
                ST_LS.treatments is right without knowing removal exists (the phone does the same). */
             treatments:(tr.data||[]).filter(function(r){ return !r.removed_at; }).map(treatFromDb),
             removedTreatments:(tr.data||[]).filter(function(r){ return !!r.removed_at; }).map(treatFromDb),
             animals:(an.data||[]).map(animalFromDb), health:(he.data||[]).map(healthFromDb), breedings:breedings,
             stockRecon:_lsRecon };
  };

  /* ---- FUEL ISSUES (diesel rebate logbook) ---------------------------------
     One row per machine per week. Append-only in practice, but re-saving a week
     replaces that week's rows client-side, so upsert on (farm_id, local_id). */
  function fuelToDb(f,fid){ var row={ farm_id:fid, local_id:String(f.id),
      issue_date:f.date||null, asset_local_id:(f.asset!=null)?String(f.asset):null,
      machine:f.machine||null, litres:(f.litres!=null)?Number(f.litres):null,
      activity:f.activity||null, act_key:f.actKey||null,
      qualifies:(f.qualifies!=null)?!!f.qualifies:null };
    /* Meter reading and place: what turns a list of litres into a logbook SARS will
       accept. Captured on the phone at the pump; nullable, and only sent once the
       column probe has seen them, on the same rule as receipt_path. */
    /* Where the row came from. The phone stamps 'phone' on a row captured at the
       pump; _fuIsField() uses it as the fourth signal, after a meter reading, a place
       and a fix, to keep the weekly grid from replacing a real dispensing. Without
       this the phone wrote it and the desktop never read it back. */
    if(CAN_FUEL_SRC) row.src=f.src||null;
    if(CAN_FUEL_METER){
      row.hour_meter=(f.hourMeter!=null&&f.hourMeter!=='')?Number(f.hourMeter):null;
      row.lat=(f.lat!=null&&f.lat!=='')?Number(f.lat):null;
      row.lon=(f.lon!=null&&f.lon!=='')?Number(f.lon):null;
      row.place=f.place||null;
    }
    return row; }
  function fuelFromDb(r){ var f={ id:r.local_id, date:r.issue_date||'',
      asset:_numIf(r.asset_local_id), machine:r.machine||'',
      litres:Number(r.litres)||0, activity:r.activity||'', actKey:r.act_key||'',
      qualifies:!!r.qualifies };
    if(r.src) f.src=r.src;
    if(r.hour_meter!=null) f.hourMeter=Number(r.hour_meter);
    if(r.lat!=null) f.lat=Number(r.lat);
    if(r.lon!=null) f.lon=Number(r.lon);
    if(r.place) f.place=r.place;
    return f; }
  load.fuel = async function(farmId, opt){
    farmId=farmId||farm.active();
    const r=await selectAll(() => client().from('fuel_issues').select('*').eq('farm_id',farmId).order('issue_date',{ascending:false}));
    if(r.error) throw r.error;
    _srvSeenNew('fuel_issues', r.data, !!(opt && opt.peek));
    return (r.data||[]).map(fuelFromDb);
  };
  var _fuelSnap=null;
  const fuel = {
    async saveAll(issues){
      issues=issues||[]; const fid=farm.active(); if(!fid) return;
      const snap=JSON.stringify(issues); if(snap===_fuelSnap) return;
      if(issues.length){
        let e=null; try{ await _sendChanged('fuel_issues', issues.map(function(f){ return fuelToDb(f,fid); })); }catch(x){ e=x||{}; }
        if(e){ console.warn('Fuel log not saved online yet — run removal_certificate_schema.sql in Supabase. ('+(e.message||e)+')'); return false; }
        try{ if(global.aiSeenAdd) global.aiSeenAdd('fuel_issues', issues.map(function(f){ return f && f.id; })); }catch(_e){}   /* -533 PH-023: on the server now */
      }
      _fuelSnap=snap; return true;
    },
    /* -538: logging a week again replaces its entries. The old ones stayed on the server and came back beside the new ones. */
    async remove(ids){ const fid=farm.active(); ids=(ids||[]).map(String); if(!fid||!ids.length) return true;
      for(let i=0;i<ids.length;i+=200){ const part=ids.slice(i,i+200), e=(await client().from('fuel_issues').delete().eq('farm_id',fid).in('local_id',part)).error; if(e) throw e; _srvForgetRows('fuel_issues','local_id',part); }
      _fuelSnap=null; return true; }
  };

  /* ══ RAINFALL sync ══ */
  function rainGaugeToDb(g,fid){ return { farm_id:fid, local_id:String(g.id), name:g.name||null,
      where_at:g.where||null, is_default:!!g.isDefault, link_type:(g.link&&g.link.type)||null,
      link_local_id:(g.link&&g.link.id!=null)?String(g.link.id):null }; }
  function rainGaugeFromDb(r){ var g={ id:r.local_id, name:r.name||'', where:r.where_at||'', isDefault:!!r.is_default, link:{} };
    if(r.link_type){ g.link={ type:r.link_type }; if(r.link_local_id) g.link.id=r.link_local_id; }
    return g; }
  function rainReadToDb(x,fid){ return { farm_id:fid, local_id:String(x.id), read_date:x.date||null,
      gauge_local_id:x.gaugeId?String(x.gaugeId):null, mm:(x.mm!=null)?Number(x.mm):null,
      source:x.src||'gauge', read_by:x.by||null, note:x.note||null }; }
  function rainReadFromDb(r){ return { id:r.local_id, date:r.read_date||'', gaugeId:r.gauge_local_id||null,
      mm:Number(r.mm)||0, src:r.source||'gauge', by:r.read_by||'', note:r.note||'' }; }

  load.rainfall = async function(farmId){
    farmId=farmId||farm.active();
    const [g,r]=await Promise.all([
      selectAll(() => client().from('rainfall_gauges').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('rainfall_readings').select('*').eq('farm_id',farmId).order('read_date',{ascending:false}))
    ]);
    if(g.error) throw g.error;
    if(r.error) throw r.error;
    /* -538: the book is merged into the device's own (hydrate and the repull), so after the first read only new rows are noted */
    _srvSeenNew('rainfall_gauges', g.data, true); _srvSeenNew('rainfall_readings', r.data, true);
    return { gauges:(g.data||[]).map(rainGaugeFromDb), log:(r.data||[]).map(rainReadFromDb) };
  };

  var _rainSnap=null;
  const rain = {
    /* Readings are append-mostly and a correction replaces one row, so this
       upserts and never clears the server copy first — the plan's
       delete-all-then-insert would lose a season to one failed insert. */
    async saveAll(state){
      state=state||(typeof window!=='undefined'&&window.ST_RAIN)||null;
      if(!state) return;
      const fid=farm.active(); if(!fid) return;
      const snap=JSON.stringify({g:state.gauges||[],l:state.log||[]});
      if(snap===_rainSnap) return true;
      const warn='Rainfall not saved online yet — run rainfall_schema.sql in Supabase.';
      if((state.gauges||[]).length){
        let e=null; try{ await _sendChanged('rainfall_gauges', state.gauges.map(function(g){ return rainGaugeToDb(g,fid); })); }catch(x){ e=x||{}; }
        if(e){ console.warn(warn+' ('+(e.message||e)+')'); return false; }
        try{ if(global.aiSeenAdd) global.aiSeenAdd('rainfall_gauges', state.gauges.map(function(g){ return g && g.id; })); }catch(_e){}   /* -538 */
      }
      if((state.log||[]).length){
        const own=state.log.filter(function(x){ return x && x.src!=='sat'; });
        if(own.length){
          let e2=null; try{ await _sendChanged('rainfall_readings', own.map(function(x){ return rainReadToDb(x,fid); })); }catch(x){ e2=x||{}; }
          if(e2){ console.warn(warn+' ('+(e2.message||e2)+')'); return false; }
          try{ if(global.aiSeenAdd) global.aiSeenAdd('rainfall_readings', own.map(function(x){ return x && x.id; })); }catch(_e){}   /* -533 PH-023 */
        }
      }
      _rainSnap=snap; return true;
    },
    async remove(localId){
      const fid=farm.active(); if(!fid||!localId) return;
      const e=(await client().from('rainfall_readings').delete().eq('farm_id',fid).eq('local_id',String(localId))).error;
      if(e) throw e;
      _srvForgetRows('rainfall_readings','local_id',[String(localId)]);
      _rainSnap=null; return true;
    },
    /* -538: a gauge taken off, and its readings, leave the server too (they came back with the next load) */
    async removeGauge(localId){
      const fid=farm.active(); if(!fid||!localId) return; const id=String(localId);
      { const e=(await client().from('rainfall_readings').delete().eq('farm_id',fid).eq('gauge_local_id',id)).error; if(e) throw e; } _srvForgetRows('rainfall_readings','gauge_local_id',[id]);
      { const e=(await client().from('rainfall_gauges').delete().eq('farm_id',fid).eq('local_id',id)).error; if(e) throw e; } _srvForgetRows('rainfall_gauges','local_id',[id]);
      _rainSnap=null; return true;
    }
  };
  /* ══ end RAINFALL sync ══ */

  /* ---- STATUTORY DOCUMENTS -------------------------------------------------
     Removal certificates now; spray records and payslips later, hence a domain
     of its own rather than hanging off livestock. Append-only and immutable:
     a correction issues a NEW number and supersedes the old, so nothing here
     is ever updated in place except the status flip on being superseded. */
  function docToDb(d,fid){ return { farm_id:fid, local_id:String(d.no), doc_type:d.doc_type||d.type||'RC',
      doc_no:d.no||null, status:d.status||'issued', issued_at:d.issuedAt||null, doc_date:d.date||null,
      move_local_id:d.moveId?String(d.moveId):null, supersedes:d.supersedes||null,
      superseded_by:d.supersededBy||null, snapshot:d.snap||null }; }
  /* lid is the row's own key, kept apart from `no`. A certificate's number IS its
     key, but a phone permit's is `PERMIT:<move>:<uid>` while its number is the one
     on the paper - and a desktop before -396 saved those permits back under the
     NUMBER, so some farms carry two rows for one permit. The register needs the key
     to tell the phone's row from that legacy copy. docToDb never reads this: the
     write path still keys on d.no and still sends RC rows only. */
  function docFromDb(r){ var d={ no:r.doc_no||r.local_id, lid:r.local_id||'', type:r.doc_type||'RC', status:r.status||'issued',
      issuedAt:r.issued_at||'', date:r.doc_date||'', moveId:r.move_local_id||null };
    if(r.supersedes) d.supersedes=r.supersedes;
    if(r.superseded_by) d.supersededBy=r.superseded_by;
    if(r.snapshot){ try{ d.snap=(typeof r.snapshot==='string')?JSON.parse(r.snapshot):r.snapshot; }catch(e){ d.snap={}; } }
    return d; }
  /* Rules are rewritten whole on every change: there are a handful of them, order is
     part of the data, and a diff would have to reconcile order anyway. sort_idx is
     stamped from the array position rather than trusted from the row. */
  function ruleToDb(r,fid,i){ return { farm_id:fid, local_id:String(r.id), match_text:String(r.match||''),
      cat_name:String(r.cat||''), rule_type:r.type||null, sort_idx:i, created_on:r.made||null }; }
  function ruleFromDb(r){ return { id:r.local_id, match:r.match_text||'', cat:r.cat_name||'',
      type:r.rule_type||'', made:r.created_on||'' }; }
  load.rules = async function(farmId){
    farmId=farmId||farm.active();
    if(!CAN_CAT_RULES) return null;                 // no table: caller keeps what is on the device
    const r=await selectAll(() => client().from('category_rules').select('*').eq('farm_id',farmId).order('sort_idx'));
    if(r.error) throw r.error;
    _srvNote('category_rules', r.data);
    return (r.data||[]).map(ruleFromDb);
  };
  var _ruleSnap=null;
  /* ---- what the computer reckons each bank line is (signed off 20 Sep 2026) ----
     Worked out ONCE on the computer, from inferCategory - the bank-import matcher,
     which applies the farmer's own filing rules first - and written down, so the
     phone reads the same answer instead of guessing with a word list of its own.
     Kept beside the transaction, never on it: a derived write would bump
     transactions.updated_at and the phone would raise a "Changed on both" card over
     a change the farmer never made (02-database/txn_looks_migration.sql). */
  const looks = {
    can(){ return CAN_LOOKS; },
    /* Every answer this farm holds, keyed by transaction id. */
    async load(farmId){
      if (!farmId || !CAN_LOOKS) return {};
      const { data, error } = await selectAll(() => client()
        .from('transaction_looks').select('txn_id,look_cat_id,look_v,rules_at').eq('farm_id', farmId));
      if (error) throw error;
      const out = {};
      (data || []).forEach(function(r){ out[r.txn_id] = { cat: r.look_cat_id || null, v: r.look_v, rulesAt: r.rules_at || null }; });
      return out;
    },
    /* The newest filing rule, so an answer older than the rules can be re-done.
       Null when the farm has no rules, or the table has no updated_at yet. */
    async rulesAt(farmId){
      if (!farmId || !CAN_CAT_RULES) return null;
      try {
        const r = await client().from('category_rules').select('updated_at')
          .eq('farm_id', farmId).order('updated_at', { ascending: false }).limit(1);
        if (r.error || !r.data || !r.data.length) return null;
        return r.data[0].updated_at || null;
      } catch (e) { return null; }
    },
    /* Rows: [{ txnId, catId, v, rulesAt }]. Upserted in one call per batch. */
    async saveMany(rows, farmId){
      const fid = farmId || farm.active();
      if (!fid || !CAN_LOOKS || !rows || !rows.length) return 0;
      const body = rows.map(function(r){
        return { txn_id: r.txnId, farm_id: fid, look_cat_id: r.catId || null,
                 look_v: r.v, rules_at: r.rulesAt || null, updated_at: new Date().toISOString() };
      });
      const { error } = await client().from('transaction_looks').upsert(body, { onConflict: 'txn_id' });
      if (error) throw error;
      return body.length;
    }
  };

  const rules = {
    async saveAll(list){
      list=list||[]; const fid=farm.active(); if(!fid || !CAN_CAT_RULES) return;
      const snap=JSON.stringify(list); if(snap===_ruleSnap) return;
      if(list.length){
        await _sendChanged('category_rules', list.map(function(r,i){ return ruleToDb(r,fid,i); }));
      }
      /* Deletes: a rule removed on this device has to disappear on the others, so drop
         anything on the server whose local_id is no longer in the list. */
      var keepRu={}; list.forEach(function(r){ keepRu[String(r.id)]=1; });
      var goneRu=_srvGone('category_rules',keepRu,'local_id');
      if(goneRu && goneRu.length){
        const e2=(await client().from('category_rules').delete().eq('farm_id',fid).in('local_id',goneRu)).error;
        if(e2) throw e2;
        _srvForgetRows('category_rules','local_id',goneRu);
      }
      _ruleSnap=snap;
      return true;
    }
  };
  load.documents = async function(farmId, opt){
    farmId=farmId||farm.active();
    const r=await selectAll(() => client().from('farm_documents').select('*').eq('farm_id',farmId).order('issued_at',{ascending:false}));
    if(r.error) throw r.error;
    _srvSeenNew('farm_documents', r.data, !!(opt && opt.peek));
    return (r.data||[]).map(docFromDb);
  };
  var _docSnap=null;
  const documents = {
    async saveAll(docs){
      docs=docs||[]; const fid=farm.active(); if(!fid) return;
      const snap=JSON.stringify(docs); if(snap===_docSnap) return;
      /* Only the certificates this app issues go back up. ST.docs also holds what the
         repull brought in from the phone — movement permits (doc_type PERMIT) and
         returns marked filed (FILING) — and docToDb keys a row by its number. A permit's
         number is not its row id, so every save wrote a SECOND copy of each phone permit;
         and a filing the farmer took back on the phone was written back by the next
         save from any tab that had loaded it. Those rows are the phone's to write. */
      var own=docs.filter(function(d){ return d && String(d.doc_type||d.type||'RC')==='RC'; });
      if(own.length){
        let e=null; try{ await _sendChanged('farm_documents', own.map(function(d){ return docToDb(d,fid); })); }catch(x){ e=x||{}; }
        /* A missing migration must not take the whole save down with it — the
           certificate is already on the device and can be re-pushed later. */
        if(e){ console.warn('Documents not saved online yet — run removal_certificate_schema.sql in Supabase. ('+(e.message||e)+')'); return false; }
        try{ if(global.aiSeenAdd) global.aiSeenAdd('farm_documents', own.map(function(d){ return d && d.no; })); }catch(_e){}   /* -533 PH-023 */
      }
      _docSnap=snap; return true;
    }
  };

  var _lsSnap=null, _lsOwed=Object.create(null);   /* -538: herds whose movement reached the server and whose own row has not yet (a save cut off half way) */
  /* -529 SA-041 (UK-012): WRITE ONLY WHAT THE FARMER CHANGED. Each area's saver skips when its state is the one it last
     saved - but after a load that memory was empty, so opening Crops, Livestock or Workers re-sent everything the server
     had just sent (and replaced all compliance logs, docs, photos and readings). markLoaded() fills the memory from the
     state the server load just applied, so a page open writes nothing; the first real edit changes the state and saves. */
  function _lsSnapOf(stls){ return JSON.stringify({c:stls.camps,h:stls.herd,b:stls.benchmarks,m:stls.moves,t:stls.treatments,rt:stls.removedTreatments,a:stls.animals,br:stls.breedings}); }
  function _cropSnapOf(stc){ return JSON.stringify({l:stc.lands,e:stc.events,i:stc.inputs,r:stc.removed}); }
  function _cropCfgSnapOf(stc){ return JSON.stringify({s:stc.season,c:stc.compliance||{}}); }
  function _orSnapOf(stf){ return JSON.stringify({b:stf.blocks,p:stf.pricing,s:stf.sprayDiary,r:stf.removedSprays,h:stf.harvest,rh:stf.removedHarvest,c:stf.comply}); }
  function _orCfgSnapOf(stf){ return JSON.stringify({m:stf.market}); }
  function _wkSnapOf(stw){ return JSON.stringify({ w:stw.workers, s:[stw.nmwRate,stw.hoursWeek,stw.taxThreshold,(stw.compliance&&stw.compliance.sdlRegistered),stw.contractTemplate], p:stw.paye, b:stw.bonus, e:stw.extra, sd:stw.seasonal, r:stw.payRuns, ps:stw.payslips }); }
  function markLoaded(areas){
    areas=areas||{}; var g=global;
    try{ if(areas.livestock && g.ST_LS) _lsSnap=_lsSnapOf(g.ST_LS); }catch(e){}
    try{ if(areas.crops && g.ST_CROP){ _cropSnap=_cropSnapOf(g.ST_CROP); _cropCfgSnap=_cropCfgSnapOf(g.ST_CROP); } }catch(e){}
    try{ if(areas.orchard && g.ST_FRUIT){ _orSnap=_orSnapOf(g.ST_FRUIT); _orCfgSnap=_orCfgSnapOf(g.ST_FRUIT); } }catch(e){}
    try{ if(areas.workers && g.ST_WORK){ _wkSnap=_wkSnapOf(g.ST_WORK); var _fid=farm.active(); if(_fid){ var _P=_wkPartsOf(g.ST_WORK,_fid); _wkPart={}; Object.keys(_P).forEach(function(k){ _wkPart[k]=_P[k].j; }); } } }catch(e){}
    /* -530: the other savers that keep a "last saved" memory - loans (renderLoans saves on every draw), fuel, rain, documents
       and the filing rules - so their first draw or toggle after a load writes nothing either. */
    try{ if(areas.loans && g.ST_LOANS){ var _ls=g.ST_LOANS; _loanSnap=JSON.stringify({ l: _ls.loans, o: _ls.overdrafts, c: _ls.coopAccounts, a: _ls.archived, cf: _ls.confirmed }); } }catch(e){}
    try{ if(areas.fuel && g.ST_FUEL && g.ST_FUEL.issues) _fuelSnap=JSON.stringify(g.ST_FUEL.issues); }catch(e){}
    try{ if(areas.rain && g.ST_RAIN) _rainSnap=JSON.stringify({g:g.ST_RAIN.gauges||[],l:g.ST_RAIN.log||[]}); }catch(e){}
    try{ if(areas.documents && g.ST && g.ST.docs) _docSnap=JSON.stringify(g.ST.docs); }catch(e){}
    try{ if(areas.rules && g.ST){ var _rl=(typeof g.catRules==='function') ? g.catRules() : g.ST.catRules; if(_rl) _ruleSnap=JSON.stringify(_rl||[]); } }catch(e){}
    try{ if(areas.plan && g.ST_PLAN) _planSnap=JSON.stringify({c:(g.ST_PLAN.crops||[]),e:(g.ST_PLAN.events||[])}); }catch(e){}
  }
  const livestock = {
    canFixTreat(){ return CAN_TREAT_FIX; },
    async saveAll(stls){
      if(!stls) return;
      const fid=farm.active(); if(!fid) return;
      const snap=_lsSnapOf(stls);
      if(snap===_lsSnap) return;
      const camps=(stls.camps||[]), herds=(stls.herd||[]), bench=(stls.benchmarks||{});
      const moves=(stls.moves||[]), treats=(stls.treatments||[]), animals=(stls.animals||[]);
      await _sendChanged('livestock_camps', camps.map(function(c){return campToDb(c,fid);}));
      /* -538: the moves go up BEFORE the herds. The load counts a move as "not in the stored count yet" when it was created after its
         herd's row was written (_lsPendingMoves): true for a move recorded on the phone, but also true for a move saved in the SAME save
         as its herd while herds went first, so a birth or sale recorded here was counted a second time on the next load. */
      const _cRows=function(){ var a=[]; herds.forEach(function(h){ a=a.concat(classRows(h,fid)); }); return a; };
      var mvOut=_srvChanged('livestock_moves', moves.map(function(m){return moveToDb(m,fid);})), hcOut=_srvChanged('herd_classes', _cRows());
      /* A herd goes with its own NEW movement (or the reload would count that movement twice) and with a changed class (the class row
         needs its herd on the server), even when nothing on the herd itself changed. */
      var _hMem=(_SRV.livestock_moves && _SRV.livestock_moves.rows) || {}, _hPr=_PRIME.livestock_moves || {}, withHerd=Object.create(null), withMove=Object.create(null);
      mvOut.forEach(function(r){ var k=_srvKey('livestock_moves',r); if(r.herd_local_id!=null && !(k in _hMem) && !(k in _hPr)) withHerd[r.herd_local_id]=withMove[r.herd_local_id]=1; });
      Object.keys(_lsOwed).forEach(function(k){ if(k.indexOf(fid+'|')===0) withHerd[k.slice(fid.length+1)]=1; }); Object.keys(withMove).forEach(function(k){ _lsOwed[fid+'|'+k]=1; });
      hcOut.forEach(function(r){ withHerd[r.herd_local_id]=1; });
      const _hRows=function(){ var all=herds.map(function(h){return herdToDb(h,fid);}), ch=_srvChanged('herds',all); return all.filter(function(r){ return withHerd[r.local_id] || ch.indexOf(r)>=0; }); };
      var hrows=_hRows();
      if(await _lsCatchMoves(stls, hrows, withMove, fid)){ hcOut=_srvChanged('herd_classes', _cRows()); hcOut.forEach(function(r){ withHerd[r.herd_local_id]=1; }); hrows=_hRows(); }
      /* a herd that had another device's move counted in goes with its whole class split */
      { var _fo=Object.create(null), _in=Object.create(null); hrows.forEach(function(r){ if(_lsFolded[fid+'|'+r.local_id]) _fo[r.local_id]=1; });
        hcOut.forEach(function(r){ _in[r.herd_local_id+'|'+r.class_key]=1; });
        if(Object.keys(_fo).length) _cRows().forEach(function(r){ if(_fo[r.herd_local_id] && !_in[r.herd_local_id+'|'+r.class_key]) hcOut.push(r); }); }
      await _sendRows('livestock_moves', mvOut);
      if(hrows.length){
        var he=(await client().from('herds').upsert(hrows,{onConflict:'farm_id,local_id'})).error;
        if(he){
          // Likely the ages/removed/planning columns aren't migrated yet — retry without them so the base herd still syncs.
          var hstripped=hrows.map(function(r){ var c={}; for(var k in r){ if(k!=='ages'&&k!=='removed'&&k!=='in_planning'&&k!=='plan_head'&&k!=='plan_month'&&k!=='plan_classes') c[k]=r[k]; } return c; });
          const he2=(await client().from('herds').upsert(hstripped,{onConflict:'farm_id,local_id'})).error;
          if(he2) throw he2;
          _srvEcho('herds', hstripped);
          console.warn('Herd age-bands/removed/planning fields not saved online yet — run the herds alter-table in livestock_breeding_schema.sql.');
        } else _srvEcho('herds', hrows);
        hrows.forEach(function(r){ delete _lsOwed[fid+'|'+r.local_id]; });
      }
      await _sendRows('herd_classes', hcOut, 'farm_id,herd_local_id,class_key');
      hrows.forEach(function(r){ delete _lsFolded[fid+'|'+r.local_id]; });
      /* Classes the farmer removed - named one by one, never "everything except
         what I happen to hold", which would take a class this tab never loaded. */
      for(const h of herds){
        var keepHc={}; (h.classes||[]).forEach(function(c){ keepHc[String(c.k)]=1; });
        var hidHc=String(h.id);
        var goneHc=_srvGone('herd_classes',keepHc,'class_key',function(r){ return String(r.herd_local_id)===hidHc; });
        if(goneHc && goneHc.length){
          const e=(await client().from('herd_classes').delete().eq('farm_id',fid)
                    .eq('herd_local_id',hidHc).in('class_key',goneHc)).error; if(e) throw e; _srvForgetRows('herd_classes','class_key',goneHc,function(r){ return String(r.herd_local_id)===hidHc; }); }
      }
      var bkeys=Object.keys(bench);
      await _sendChanged('livestock_benchmarks', bkeys.map(function(k){return {farm_id:fid,bench_key:k,bench_value:Number(bench[k])};}), 'farm_id,bench_key');
      { var keepBm={}; bkeys.forEach(function(k){ keepBm[String(k)]=1; });
        var goneBm=_srvGone('livestock_benchmarks',keepBm,'bench_key');
        if(goneBm && goneBm.length){ const e=(await client().from('livestock_benchmarks').delete()
              .eq('farm_id',fid).in('bench_key',goneBm)).error; if(e) throw e; _srvForgetRows('livestock_benchmarks','bench_key',goneBm); } }
      // treatments are an append-only log: upsert by local_id, no prune
      { var trRows=treats.map(function(t){return treatToDb(t,fid);});
        (stls.removedTreatments||[]).forEach(function(t){ if(t && t.id!=null) trRows.push(treatToDb(t,fid)); });
        if(trRows.length) await _upsertSplit('livestock_treatments', trRows); }
      var arows=_srvChanged('animals', animals.map(function(a){return animalToDb(a,fid);}));
      if(arows.length){
        var ae=(await client().from('animals').upsert(arows,{onConflict:'farm_id,local_id'})).error;
        if(ae){
          // Cascading retry so an un-migrated NEWER column never throws away an OLDER one that already syncs fine.
          // Tier 2 = "Dairy fast-start" (status/due_approx/parity/weight) — the newest additions, most likely absent.
          // Tier 3 = also drop Phase-2a/2b pedigree/repro (dob/dam/sire/repro) — for a farm with no migrations at all.
          function stripKeys(rows,keys){ return rows.map(function(r){ var c={}; for(var k in r){ if(keys.indexOf(k)<0) c[k]=r[k]; } return c; }); }
          var TIER2=['status','due_approx','parity','weight'];
          var TIER3=['dob','dam','sire','repro'].concat(TIER2);
          var e2=(await client().from('animals').upsert(stripKeys(arows,TIER2),{onConflict:'farm_id,local_id'})).error;
          if(!e2){
            console.warn('Animal weight/dairy-status fields (status/due_approx/parity/weight) not saved online yet — run the newest animals alter-table in livestock_breeding_schema.sql.');
          } else {
            const e3=(await client().from('animals').upsert(stripKeys(arows,TIER3),{onConflict:'farm_id,local_id'})).error;
            if(e3) throw e3;
            console.warn('Animal pedigree/repro/weight (dob/dam/sire/repro/status/due_approx/parity/weight) not saved online yet — run the animals alter-table in livestock_breeding_schema.sql.');
          }
        } else _srvEcho('animals', arows);
      }
      // Breeding — resilient: if the migration hasn't been run, keep the rest of the save working.
      var breedings=(stls.breedings||[]), _breedErr=null;
      if(breedings.length){ try{ await _sendChanged('livestock_breedings', breedings.map(function(b){return breedingToDb(b,fid);})); }
        catch(be){ _breedErr=be; console.warn('Breeding records not saved online yet — run livestock_breeding_schema.sql in Supabase. ('+(be&&be.message||be)+')'); } }
      /* Not marked saved: the rest went, the breeding records are sent again next time. */
      if(_breedErr) throw _breedErr;
      _lsSnap=snap;
      return true;
    },
    /* -538: a move the repull brought in has been counted into its herd (index.html, _aiApplyMergedMove) */
    countOf(h){ return _lsCountOf(h); }, countedIn(h, was){ _lsCounted(h, was); },
    async addHealth(h){ const fid=farm.active(); if(!fid||!h) return; const row=healthToDb(h,fid); /* local_id has always been sent; using it on the way in too means a retry writes the dosing once (-411). */ const q=(row.local_id!=null&&row.local_id!=='')?client().from('livestock_health').upsert(row,{onConflict:'farm_id,local_id'}):client().from('livestock_health').insert(row); const e=(await q).error; if(e) throw e; return true; },
    async removeAnimal(localId){ const fid=farm.active(); if(!fid||localId==null) return; const e=(await client().from('animals').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; _srvForgetRows('animals','local_id',[String(localId)]); _lsSnap=null; return true; },
    async removeMove(localId){ const fid=farm.active(); if(!fid||localId==null) return; const e=(await client().from('livestock_moves').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; _srvForgetRows('livestock_moves','local_id',[String(localId)]); _lsSnap=null; return true; },   /* -529 SA-043 */
    async removeHerd(localId){ const fid=farm.active(); if(!fid||localId==null) return; const e=(await client().from('herds').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; _srvForgetRows('herds','local_id',[String(localId)]); _srvForgetRows('herd_classes','herd_local_id',[String(localId)]); _lsSnap=null; return true; },
    async removeCamp(localId){ const fid=farm.active(); if(!fid||localId==null) return; const e=(await client().from('livestock_camps').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; _srvForgetRows('livestock_camps','local_id',[String(localId)]); _lsSnap=null; return true; }
  };

  // ---- CROPS (lands, events, inputs) — 3b-i --------------------------------
  // ST_CROP is source of truth; DB mirrors it. Land ids stay as local_id text
  // so 'crop:<type>' tags + crop profit (keyed off land.crop/yields) keep working.
  // Lands edit-in-place (upsert); events/inputs append-only (upsert, no prune —
  // no delete UI). Config (prices/compliance/season) is 3b-ii.
  function landToDb(l,fid){ return { farm_id:fid, local_id:String(l.id), name:l.name||null, area:(l.area!=null&&l.area!=='')?Number(l.area):null, crop:l.crop||null, cultivar:l.cultivar||null, gmo:!!l.gmo, irrigated:!!l.irrigated, planted:l.planted||null, harvest:l.harvest||null, stage:l.stage||null, target_yield:(l.targetYield!=null&&l.targetYield!=='')?Number(l.targetYield):null, actual_yield:(l.actualYield!=null&&l.actualYield!=='')?Number(l.actualYield):null, input_per_ha:(l.inputPerHa!=null&&l.inputPerHa!=='')?Number(l.inputPerHa):null, prev_crop:l.prevCrop||null, price:(l.price!=null&&l.price!=='')?Number(l.price):null, plan_link:l.planId||null }; }
  function landFromDb(r){ var l={ id:_numIf(r.local_id), name:r.name||'', area:Number(r.area)||0, crop:r.crop||'', cultivar:r.cultivar||'', gmo:!!r.gmo, irrigated:!!r.irrigated, planted:r.planted||'', harvest:r.harvest||'', stage:r.stage||'', targetYield:Number(r.target_yield)||0, actualYield:(r.actual_yield!=null)?Number(r.actual_yield):null, inputPerHa:Number(r.input_per_ha)||0, prevCrop:r.prev_crop||'' }; if(r.price) l.price=Number(r.price); if(r.plan_link) l.planId=r.plan_link; return l; }
  function cevToDb(e,fid){ return { farm_id:fid, local_id:String(e.id), land_local_id:(e.land!=null)?String(e.land):null, kind:e.kind||null, event_date:e.date||null, note:e.note||null, tons:(e.tons!=null)?Number(e.tons):null, yield_val:(e.yield!=null)?Number(e.yield):null, cert:e.cert||null }; }
  function cevFromDb(r){ var e={ id:r.local_id, land:_numIf(r.land_local_id), kind:r.kind||'', date:r.event_date||'', note:r.note||'' }; if(r.tons!=null) e.tons=Number(r.tons); if(r.yield_val!=null) e.yield=Number(r.yield_val); if(r.cert) e.cert=r.cert; return e; }
  function cinToDb(i,fid){ var row = { farm_id:fid, local_id:String(i.id), land_local_id:(i.land!=null)?String(i.land):null, input_date:i.date||null, product:i.product||null, reg:i.reg||null, kind:i.kind||null, rate:i.rate||null, batch:i.batch||null, by_who:i.by||null, operator_cert:i.operatorCert||null, target_for:i.targetFor||null, phi:(i.phi!=null)?parseInt(i.phi,10):null, cost_per_ha:(i.costPerHa!=null)?Number(i.costPerHa):null };
    if(CAN_INPUT_WEATHER) row.weather = i.weather || null;
    /* -485 (5a C14): the water volume, the equipment and the active ingredient a spray register
       prints. water_l_ha is numeric: anything that is not a clean number goes as null. */
    if(CAN_INPUT_PARTS){
      var _wl = (i.water!=null && String(i.water).trim()!=='') ? Number(String(i.water).replace(',', '.')) : null;
      row.water_l_ha = (_wl!=null && isFinite(_wl)) ? _wl : null;
      row.equipment = i.equipment || null; row.active_ingredient = i.active || null;
    }
    if(CAN_INPUT_FIX) _fixCols(row, i);
    return row; }
  function cinFromDb(r){ return { id:r.local_id, land:_numIf(r.land_local_id), date:r.input_date||'', product:r.product||'', reg:r.reg||'', kind:r.kind||'', rate:r.rate||'', batch:r.batch||'', by:r.by_who||'', operatorCert:r.operator_cert||'', targetFor:r.target_for||'', phi:Number(r.phi)||0, costPerHa:Number(r.cost_per_ha)||0,
    weather:r.weather||'',
    water:(r.water_l_ha!=null)?Number(r.water_l_ha):'', equipment:r.equipment||'', active:r.active_ingredient||'',
    removed:r.removed_at?{at:r.removed_at, reason:r.removed_reason||'', by:r.removed_by||''}:undefined,
    changes:(Array.isArray(r.changes)&&r.changes.length)?r.changes:undefined }; }

  // ---- crop compliance: relational (Option A) — settings row + areas + children
  // ST_CROP.compliance is one farm-level record: flat scalar settings, tracked{}/
  // cadence{} maps (per area) and logs{}/docs{} (per area) + waterReadings[].
  // Doc files (url) and log photos are base64 blobs — deferred to Storage; metadata persists.
  var CC_AREAS=['chem','water','gmo','invasive','seed','soil','ohs','diesel','export'];
  // [appKey, dbCol, type]  type: t=text n=number i=int b=bool
  var CC_SET=[['waterWUL','water_wul','t'],['waterAuthorised','water_authorised','n'],['waterUsed','water_used','n'],['waterMetered','water_metered','b'],['gmoStewardshipDoc','gmo_stewardship_doc','b'],['gmoRefugeLogged','gmo_refuge_logged','b'],['gmoRefugePct','gmo_refuge_pct','t'],['invasiveRegister','invasive_register','b'],['invasiveOutstanding','invasive_outstanding','t'],['invasiveLastAction','invasive_last_action','t'],['seedCertified','seed_certified','b'],['retainedSeed','retained_seed','b'],['seedNote','seed_note','t'],['soilPractice','soil_practice','t'],['soilTest','soil_test','t'],['operatorsTrained','operators_trained','i'],['operatorsTotal','operators_total','i'],['ppeIssued','ppe_issued','b'],['firstAidKit','first_aid_kit','b'],['workerTraining','worker_training','t'],['sdsRegister','sds_register','b'],['containerDisposal','container_disposal','b'],['dieselLitres','diesel_litres','n'],['dieselLogbook','diesel_logbook','b'],['exportReady','export_ready','b'],['exportScheme','export_scheme','t']];
  function ccSettToDb(c,fid){ c=c||{}; var row={farm_id:fid}; CC_SET.forEach(function(f){ var v=c[f[0]]; if(v===undefined||v===null||v===''){ row[f[1]]=null; } else if(f[2]==='b'){ row[f[1]]=!!v; } else if(f[2]==='i'){ row[f[1]]=parseInt(v,10); } else if(f[2]==='n'){ row[f[1]]=Number(v); } else { row[f[1]]=String(v); } }); return row; }
  function ccSettFromDb(r){ var c={}; CC_SET.forEach(function(f){ var v=r?r[f[1]]:null; if(v==null){ c[f[0]]=(f[2]==='b')?false:((f[2]==='n'||f[2]==='i')?0:''); } else { c[f[0]]=(f[2]==='b')?!!v:((f[2]==='n'||f[2]==='i')?Number(v):String(v)); } }); return c; }

  load.crops = async function(farmId){
    farmId = farmId || farm.active();
    const [ld,ev,ip,cfg,cs,ca,cl,cd,cr,cp] = await Promise.all([
      client().from('crop_lands').select('*').eq('farm_id',farmId).order('created_at'),
      selectAll(() => client().from('crop_events').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('crop_inputs').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      client().from('farms').select('crop_season').eq('id',farmId).single(),
      client().from('crop_compliance_settings').select('*').eq('farm_id',farmId),
      client().from('crop_compliance_areas').select('*').eq('farm_id',farmId),
      selectAll(() => client().from('crop_compliance_logs').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('crop_compliance_docs').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('crop_compliance_readings').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('crop_compliance_log_photos').select('*').eq('farm_id',farmId).order('sort_idx'))
    ]);
    for(const r of [ld,ev,ip]) if(r.error) throw r.error;
    for(const r of [cs,ca,cl,cd,cr,cp]) if(r&&r.error) throw r.error;
    _srvNote('crop_lands', ld.data);   _srvNote('crop_events', ev.data);   _srvNote('crop_inputs', ip.data);
    _srvNote('crop_compliance_areas',      ca && ca.data);
    _srvNote('crop_compliance_logs',       cl && cl.data);
    _srvNote('crop_compliance_docs',       cd && cd.data);
    _srvNote('crop_compliance_readings',   cr && cr.data);
    _srvNote('crop_compliance_log_photos', cp && cp.data);
    // compliance: reconstruct the farm-level record from its tables. Authoritative
    // only when the farm has saved before (settings row / any area rows); else null so
    // ai-auth keeps the app's default structure (tracked/cadence keys the UI needs).
    var settingsRow=(cs&&cs.data&&cs.data[0])||null;
    var areaRows=(ca&&ca.data)||[];
    var hasSaved=!!settingsRow || areaRows.length>0 ||
      ((cl&&cl.data&&cl.data.length)||(cd&&cd.data&&cd.data.length)||(cr&&cr.data&&cr.data.length));
    var compliance=null;
    if(hasSaved){
      var tracked={}, cadence={};
      areaRows.forEach(function(r){ tracked[r.area_key]=(r.tracked!==false); if(r.cadence_months!=null) cadence[r.area_key]=Number(r.cadence_months); });
      var logs={}; (cl.data||[]).forEach(function(r){ (logs[r.area_key]=logs[r.area_key]||[]).push({date:r.log_date||'',what:r.what||'',note:r.note||'',photos:[]}); });
      // attach log photos to their log by (area_key, log_idx)
      (cp&&cp.data||[]).forEach(function(r){ var arr=logs[r.area_key]; if(arr && arr[r.log_idx]){ arr[r.log_idx].photos.push({name:r.name||'',kind:r.kind||'',url:r.url||''}); } });
      var docs={}; (cd.data||[]).forEach(function(r){ (docs[r.area_key]=docs[r.area_key]||[]).push({name:r.name||'',kind:r.kind||'',expiry:r.expiry||'',added:r.added||'',url:r.url||''}); });
      var waterReadings=(cr.data||[]).map(function(r){ return {date:r.reading_date||'',m3:(r.m3!=null?Number(r.m3):0)}; });
      compliance={ settings:ccSettFromDb(settingsRow), tracked:tracked, cadence:cadence, logs:logs, docs:docs, waterReadings:waterReadings };
    }
    return { lands:(ld.data||[]).map(landFromDb), events:(ev.data||[]).map(cevFromDb), inputs:(ip.data||[]).filter(function(r){return !r.removed_at;}).map(cinFromDb), removed:(ip.data||[]).filter(function(r){return !!r.removed_at;}).map(cinFromDb),
             season:(cfg.data && cfg.data.crop_season) || null,
             compliance:compliance };
  };

  var _cropSnap=null;
  var _cropCfgSnap=null;
  var _cropCfgGate=Promise.resolve();   // serializes saveConfig so concurrent/rapid calls never overlap (delete-all+insert would otherwise race into duplicate rows)
  const crop = {
    /* May this device remove an input? Only once the server can store the removal. */
    canFix(){ return CAN_INPUT_FIX; },
    async saveAll(stc){
      if(!stc) return;
      const fid=farm.active(); if(!fid) return;
      const snap=_cropSnapOf(stc);
      if(snap===_cropSnap) return;
      const lands=(stc.lands||[]), events=(stc.events||[]), inputs=(stc.inputs||[]).concat(stc.removed||[]);
      await _sendChanged('crop_lands', lands.map(function(l){return landToDb(l,fid);}));
      await _sendChanged('crop_events', events.map(function(x){return cevToDb(x,fid);}));
      if(inputs.length) await _upsertSplit('crop_inputs', inputs.map(function(x){return cinToDb(x,fid);}));
      _cropSnap=snap;
      return true;
    },
    /* -538: a deleted field and its events leave the server too (they came back on the next load). Its spray and fertiliser records are
       never deleted here: the app marks them removed, and the save above carries that. */
    async removeLand(localId){ const fid=farm.active(); if(!fid||localId==null) return; const id=String(localId);
      { const e=(await client().from('crop_events').delete().eq('farm_id',fid).eq('land_local_id',id)).error; if(e) throw e; } _srvForgetRows('crop_events','land_local_id',[id]);
      { const e=(await client().from('crop_lands').delete().eq('farm_id',fid).eq('local_id',id)).error; if(e) throw e; } _srvForgetRows('crop_lands','local_id',[id]);
      _cropSnap=null; return true; },
    // 3b-ii: season stays on the farm row; compliance is now relational (5 tables).
    async saveConfig(stc){
      if(!stc) return;
      const fid=farm.active(); if(!fid) return;
      // serialize: wait for any in-flight saveConfig, so the delete-all/insert writes below never overlap and race into duplicate rows
      var _prev=_cropCfgGate, _rel; _cropCfgGate=new Promise(function(r){ _rel=r; });
      try{ await _prev; }catch(e){}
      try {
      const c=stc.compliance||{};
      const snap=_cropCfgSnapOf(stc);
      if(snap===_cropCfgSnap) return true;
      // season on the farm row
      { const e=(await client().from('farms').update({ crop_season:stc.season||null }).eq('id',fid)).error; if(e) throw e; }
      // settings: single row per farm
      { const e=(await client().from('crop_compliance_settings').upsert(ccSettToDb(c,fid),{onConflict:'farm_id'})).error; if(e) throw e; }
      // areas: write all known area keys (tracked + cadence). 'tracked unless false' mirrors the UI.
      var trk=c.tracked||{}, cad=c.cadence||{};
      var areaRows=CC_AREAS.map(function(k){ return { farm_id:fid, area_key:k, tracked:(trk[k]!==false), cadence_months:(cad[k]!=null?parseInt(cad[k],10):null) }; });
      { const e=(await client().from('crop_compliance_areas').upsert(areaRows,{onConflict:'farm_id,area_key'})).error; if(e) throw e; }
      // logs: replace-all (per area)
      var logRows=[]; var L=c.logs||{}; Object.keys(L).forEach(function(area){ (L[area]||[]).forEach(function(g,i){ logRows.push({farm_id:fid,area_key:area,log_date:g.date||null,what:g.what||null,note:g.note||null,sort_idx:i}); }); });
      { const e=await replaceAllRows('crop_compliance_logs',fid,logRows); if(e) throw e; }
      // docs: replace-all (per area) — metadata only; file blobs deferred to Storage
      var docRows=[]; var D=c.docs||{}; Object.keys(D).forEach(function(area){ (D[area]||[]).forEach(function(d,i){ docRows.push({farm_id:fid,area_key:area,name:d.name||null,kind:d.kind||null,expiry:d.expiry||null,added:d.added||null,url:d.url||null,sort_idx:i}); }); });
      { const e=await replaceAllRows('crop_compliance_docs',fid,docRows); if(e) throw e; }
      // log photos: replace-all, one row per photo, keyed to its log by (area_key, log_idx)
      var photoRows=[]; Object.keys(L).forEach(function(area){ (L[area]||[]).forEach(function(g,li){ (g.photos||[]).forEach(function(p,pi){ photoRows.push({farm_id:fid,area_key:area,log_idx:li,name:p.name||null,kind:p.kind||null,url:p.url||null,sort_idx:pi}); }); }); });
      { const e=await replaceAllRows('crop_compliance_log_photos',fid,photoRows); if(e) throw e; }
      // water meter readings: replace-all
      var rdRows=[]; (c.waterReadings||[]).forEach(function(rd,i){ rdRows.push({farm_id:fid,area_key:'water',reading_date:rd.date||null,m3:(rd.m3!=null?Number(rd.m3):null),sort_idx:i}); });
      { const e=await replaceAllRows('crop_compliance_readings',fid,rdRows); if(e) throw e; }
      _cropCfgSnap=snap;
      return true;
      } finally { _rel(); }
    }
  };

  // ---- ORCHARDS (blocks, pricing, sprays, harvest) — 3c-i -----------------
  // Blocks are the canonical set (set-sync). Pricing is 1 row/block + a child
  // table for the variable others[] lines. Sprays/harvest are append logs.
  // PHI (safe-to-pick) is NOT stored — it is recomputed from sprays on load.
  function _n(v){ return (v!=null&&v!=='')?Number(v):null; }
  function obToDb(b,fid){ var row = { farm_id:fid, local_id:String(b.id), cat:b.cat||null, icon:b.icon||null, name:b.name||null, cultivar:b.cultivar||null, root:b.root||null, plant:(b.plant!=null)?String(b.plant):null, age:(b.age!=null&&b.age!=='')?parseInt(b.age,10):null, ha:_n(b.ha), trees:(b.trees!=null&&b.trees!=='')?parseInt(b.trees,10):null, status:b.status||null, status_tag:b.statusTag||null, tons:_n(b.tons), exp:_n(b.exp), carton_kg:_n(b.cartonKg), margin:_n(b.margin), estab:b.estab||null, estab_yr:(b.estabYr!=null&&b.estabYr!=='')?parseInt(b.estabYr,10):null, writeoff:_n(b.writeoff), per_unit:_n(b.perUnit), unit_word:b.unitWord||null, curve:b.curve||null, cover:b.cover||null, plan:(b.plan!=null)?!!b.plan:null, grade:_n(b.grade), unit:b.unit||null, days:(b.days!=null&&b.days!=='')?parseInt(b.days,10):null, pick_from:b.pickFrom||null, cycle:b.cycle||null, removed:(b.removed!=null)?!!b.removed:null };
    /* Not cosmetic: orBlockMarkets() GUESSES when this is missing, and the guess picks
       which pre-harvest interval governs safe-to-pick. */
    if(CAN_ORCH_MARKETS) row.markets = (b.markets && b.markets.length) ? b.markets : null;
    /* -485 (5b F14): row x tree spacing, as the farmer typed it ("4 m × 2 m"). */
    if(CAN_ORCH_SPACING) row.spacing = b.space || null;
    if(CAN_ORCH_PAY) row.pay = _blockPayOut(b);   /* -495: the block's planner fields (pool, pay weeks, pick slots...) */
    return row; }
  /* "4 m × 2 m" -> {row:4, tree:2}; anything else -> null. */
  function _obSpacing(s){ var m=String(s||'').replace(/,/g,'.').match(/(\d+(?:\.\d+)?)\s*m?\s*(?:x|×|\*|by|\/)\s*(\d+(?:\.\d+)?)/i); return m ? { row:parseFloat(m[1]), tree:parseFloat(m[2]) } : null; }
  function obFromDb(r){ var b={ id:r.local_id, cat:r.cat||'', icon:r.icon||'', name:r.name||'', cultivar:r.cultivar||'', status:r.status||'', statusTag:r.status_tag||'' };
    if(r.root!=null) b.root=r.root; if(r.plant!=null) b.plant=_numIf(r.plant); if(r.age!=null) b.age=Number(r.age); if(r.ha!=null) b.ha=Number(r.ha); if(r.trees!=null) b.trees=Number(r.trees); if(r.tons!=null) b.tons=Number(r.tons); if(r.exp!=null) b.exp=Number(r.exp); if(r.carton_kg!=null) b.cartonKg=Number(r.carton_kg); if(r.margin!=null) b.margin=Number(r.margin); if(r.estab!=null) b.estab=r.estab; if(r.estab_yr!=null) b.estabYr=Number(r.estab_yr); if(r.writeoff!=null) b.writeoff=Number(r.writeoff); if(r.per_unit!=null) b.perUnit=Number(r.per_unit); if(r.unit_word!=null) b.unitWord=r.unit_word; if(r.curve!=null) b.curve=r.curve; if(r.cover!=null) b.cover=r.cover; if(r.plan!=null) b.plan=!!r.plan; if(r.grade!=null) b.grade=Number(r.grade); if(r.unit!=null) b.unit=r.unit; if(r.days!=null) b.days=Number(r.days); if(r.pick_from!=null) b.pickFrom=r.pick_from; if(r.cycle!=null) b.cycle=r.cycle; if(r.removed!=null) b.removed=!!r.removed;
    if(r.spacing){ b.space=String(r.spacing); var _sp=_obSpacing(r.spacing); if(_sp){ b.spaceRow=_sp.row; b.spaceTree=_sp.tree; } }
    if(r.pay!=null) _blockPayIn(b, r.pay);   /* -495 */
    return b; }
  // compliance item: persist full item (queryable) ; load overlays user fields onto app defaults
  function ociToDb(key,c,fid){ c=c||{}; return { farm_id:fid, item_key:String(key), kind:c.type||null, icon:c.ic||null, title:c.title||null, what:c.what||null, status:c.status||null, status_tag:c.statusTag||null, expiry:c.expiry||null, cropcat:c.cropcat||null, log:(c.log!=null)?String(c.log):null }; }
  function opToDb(blockId,p,fid){ p=p||{}; var lo=p.local||{}; return { farm_id:fid, block_local_id:String(blockId), price:_n(p.price), comm:_n(p.comm), pack:_n(p.pack), ship:_n(p.ship), levy:_n(p.levy), levy_name:p.levyName||null, local_price:_n(lo.price), local_comm:_n(lo.comm), local_trans:_n(lo.trans), local_other:_n(lo.other) }; }
  function opFromDb(r,others){ return { price:Number(r.price)||0, comm:Number(r.comm)||0, pack:Number(r.pack)||0, ship:Number(r.ship)||0, levy:Number(r.levy)||0, levyName:r.levy_name||'', others:(others&&others.length)?others:[{label:'Other costs',amt:0}], local:{price:Number(r.local_price)||0,comm:Number(r.local_comm)||0,trans:Number(r.local_trans)||0,other:Number(r.local_other)||0} }; }
  /* rate, batch, the operator's certificate and the weather at application are what
     GlobalG.A.P. 32.02.01/02 asks for and what the register prints. Gated: a database
     without the migration must still save the spray, minus the particulars. */
  function osToDb(s,cat,fid){ var row = { farm_id:fid, local_id:String(s.id), cropcat:cat||null, block_local_id:(s.bid!=null&&s.bid!=='')?String(s.bid):null, product:s.product||null, reg:s.reg||null, target_for:s.forx||null, applied_by:s.by||null, spray_date:s.dateISO||null, phi_eu:_n(s.phi&&s.phi.eu), phi_uk:_n(s.phi&&s.phi.uk), phi_us:_n(s.phi&&s.phi.us), phi_local:_n(s.phi&&s.phi.local), title:s.t||null, sub:s.s||null, icon:s.ic||null };
    if(CAN_ORCH_ATT) row.att = s.att || null;
    if(CAN_ORCH_PARTS){
      row.rate = s.rate || null; row.batch = s.batch || null;
      row.operator_cert = s.cert || null; row.weather = s.weather || null;
    }
    /* -487 SF-14: the water volume, the equipment and the active ingredient (as crop_inputs since -485). */
    if(CAN_ORCH_PARTS2){
      var _owl = (s.water!=null && s.water!=='') ? Number(String(s.water).replace(',','.')) : null;
      row.water_l_ha = (_owl!=null && isFinite(_owl)) ? _owl : null;
      row.equipment = s.equipment || null; row.active_ingredient = s.active || null;
    }
    if(CAN_ORCH_FIX) _fixCols(row, s);
    return row; }
  function osFromDb(r){ return { id:r.local_id, ic:r.icon||'\uD83E\uDDEA', t:r.title||'', s:r.sub||'', phi:{eu:Number(r.phi_eu)||0,uk:Number(r.phi_uk)||0,us:Number(r.phi_us)||0,local:Number(r.phi_local)||0}, bid:r.block_local_id||'', product:r.product||'', reg:r.reg||'', forx:r.target_for||'', by:r.applied_by||'', dateISO:r.spray_date||'', cropcat:r.cropcat||'', att:r.att||undefined,
    rate:r.rate||'', batch:r.batch||'', cert:r.operator_cert||'', weather:r.weather||'',
    water:(r.water_l_ha!=null)?Number(r.water_l_ha):'', equipment:r.equipment||'', active:r.active_ingredient||'',
    removed:r.removed_at?{at:r.removed_at, reason:r.removed_reason||'', by:r.removed_by||''}:undefined,
    changes:(Array.isArray(r.changes)&&r.changes.length)?r.changes:undefined }; }
  function ohToDb(h,fid){ var row = { farm_id:fid, local_id:String(h.id), cropcat:h.cat||null, block_local_id:(h.bid!=null&&h.bid!=='')?String(h.bid):null, bins:_n(h.bins), tons:_n(h.tons!=null?h.tons:h.tn), cartons:_n(h.cartons), top_grade_pct:_n(h.grade), sold_to:h.to||null, amount:_n(h.money), pick_date:h.dateISO||null, title:h.t||null, sub:h.s||null, revenue:h.r||null, icon:h.ic||null };
    /* The delivery note the farmer attached to this pick. Its bytes are already in
       Storage; without this the pointer died here and the file was orphaned. */
    if(CAN_ORCH_ATT) row.att = h.att || null;
    if(CAN_HARV_FIX) _fixCols(row, h);
    /* -487: the pick's payment - paid or not, when, how much, and WHICH bank line (paidKey) it is matched to, so
       another device never offers that bank line for a second pick. It lived on one device only. */
    if(CAN_HARV_PAY) row.payment = _ohPay(h);
    return row; }
  function _ohPay(h){ if(!h || (h.paid==null && !h.paidKey && !h.remitBatch)) return null;
    return { paid:(h.paid==null)?null:!!h.paid, on:h.paidISO||null, amt:(h.paidAmt!=null&&h.paidAmt!=='')?Number(h.paidAmt):null, key:h.paidKey||null, by:h.paidBy||null, batch:h.paidBatch||null, remit:h.remitBatch||null }; }
  function _ohPayRead(h, p){ if(!p || typeof p!=='object') return h;
    if(p.paid!=null) h.paid=!!p.paid; if(p.on) h.paidISO=p.on; if(p.amt!=null) h.paidAmt=Number(p.amt); if(p.key) h.paidKey=p.key;
    if(p.by) h.paidBy=p.by; if(p.batch) h.paidBatch=p.batch; if(p.remit) h.remitBatch=p.remit; return h; }
  function ohFromDb(r){ return _ohPayRead(_fixRead({ id:r.local_id, ic:r.icon||'\uD83C\uDF4A', t:r.title||'', s:r.sub||'', r:r.revenue||'\u2014', cat:r.cropcat||'', bid:r.block_local_id||'', tn:Number(r.tons)||0, tons:Number(r.tons)||0, cartons:Number(r.cartons)||0, to:r.sold_to||'', money:Number(r.amount)||0, dateISO:r.pick_date||'', att:r.att||undefined }, r), r.payment); }

  load.orchard = async function(farmId){
    farmId = farmId || farm.active();
    const [bl,dc,pr,po,sp,hv,ci,cd,cc,cr,cfg] = await Promise.all([
      selectAll(() => client().from('orchard_blocks').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('orchard_block_docs').select('*').eq('farm_id',farmId).order('sort_idx')),
      client().from('orchard_pricing').select('*').eq('farm_id',farmId),
      client().from('orchard_pricing_others').select('*').eq('farm_id',farmId).order('sort_idx'),
      selectAll(() => client().from('orchard_sprays').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('orchard_harvest').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      client().from('orchard_compliance_items').select('*').eq('farm_id',farmId),
      client().from('orchard_compliance_docs').select('*').eq('farm_id',farmId).order('sort_idx'),
      selectAll(() => client().from('orchard_compliance_checks').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('orchard_compliance_readings').select('*').eq('farm_id',farmId).order('sort_idx')),
      client().from('farms').select('orchard_market').eq('id',farmId).single()
    ]);
    for(const r of [bl,dc,pr,po,sp,hv,ci,cd,cc,cr]) if(r.error) throw r.error;
    _srvNote('orchard_blocks', bl.data);              _srvNote('orchard_block_docs', dc.data);
    _srvNote('orchard_pricing', pr.data);             _srvNote('orchard_pricing_others', po.data);
    _srvNote('orchard_sprays', sp.data);              _srvNote('orchard_harvest', hv.data);
    _srvNote('orchard_compliance_items', ci.data);    _srvNote('orchard_compliance_docs', cd.data);
    _srvNote('orchard_compliance_checks', cc.data);   _srvNote('orchard_compliance_readings', cr.data);
    var docsByBlock={}; (dc.data||[]).forEach(function(d){ (docsByBlock[d.block_local_id]=docsByBlock[d.block_local_id]||[]).push({name:d.name,kind:d.kind,added:d.added,id:d.local_id||undefined,path:d.path||undefined}); });
    var blocks=(bl.data||[]).map(function(r){ var b=obFromDb(r); b.docs=docsByBlock[b.id]||[];
      if(r.markets && r.markets.length) b.markets=r.markets;
      return b; });
    /* -485: spacing typed before the column existed lived only on this device. Carried onto the
       server's copy of the same block once, then sent by the app's next orchard save. */
    if(CAN_ORCH_PAY && _migOnce('bmbpay_blocks')) _bmbPushNote('orchard', _bmbCarry(blocks, global.ST_FRUIT && global.ST_FRUIT.blocks, function(x){ return String(x.id); }, _BMB_BLOCK_KEYS));   /* -495: once */
    if(CAN_ORCH_SPACING && _migOnce('spacing')){
      var _locB = (global.ST_FRUIT && Array.isArray(global.ST_FRUIT.blocks)) ? global.ST_FRUIT.blocks : [], _carried = 0;
      blocks.forEach(function(b){
        if(b.space) return;
        var lb = _locB.filter(function(x){ return x && String(x.id) === String(b.id); })[0];
        var sp = lb && (lb.space || lb.spacing);
        if(sp){ b.space = String(sp); var _p = _obSpacing(sp); if(_p){ b.spaceRow = _p.row; b.spaceTree = _p.tree; } _carried++; }
      });
      if(_carried) _migNote('spacing', _carried);
    }
    var othByBlock={}; (po.data||[]).forEach(function(o){ (othByBlock[o.block_local_id]=othByBlock[o.block_local_id]||[]).push({label:o.label||'',amt:Number(o.amt)||0}); });
    var pricing={}; (pr.data||[]).forEach(function(r){ pricing[r.block_local_id]=opFromDb(r,othByBlock[r.block_local_id]||[]); });
    /* A removed spray is held apart from the diary, so the safe-to-pick grid, the register
       and every other reader of sprayDiary are right without knowing removal exists. */
    var sprayDiary={}, removedSprays=[]; (sp.data||[]).forEach(function(r){ var s=osFromDb(r); if(r.removed_at){ removedSprays.push(s); return; } (sprayDiary[s.cropcat]=sprayDiary[s.cropcat]||[]).push(s); });
    var harvest=[], removedHarvest=[]; (hv.data||[]).forEach(function(r){ (r.removed_at?removedHarvest:harvest).push(ohFromDb(r)); });
    /* -487: a pick's payment and an orchard spray's particulars kept on this device before their columns existed are
       carried onto the server's copy of the same row once, then sent by the app's next orchard save. */
    if(CAN_HARV_PAY && _migOnce('pickpay')){
      var _locH = (global.ST_FRUIT && Array.isArray(global.ST_FRUIT.harvest)) ? global.ST_FRUIT.harvest : [], _cH = 0;
      harvest.forEach(function(h){ if(h.paidKey || h.paidISO) return;
        var lh = _locH.filter(function(x){ return x && String(x.id) === String(h.id); })[0];
        if(lh && (lh.paidKey || lh.paidISO || lh.paid!=null)){ ['paid','paidISO','paidAmt','paidKey','paidBy','paidBatch','remitBatch'].forEach(function(k){ if(lh[k]!=null) h[k]=lh[k]; }); _cH++; } });
      if(_cH) _migNote('pickpay', _cH);
    }
    if(CAN_ORCH_PARTS2 && _migOnce('orchsprayparts')){
      var _locS = (global.ST_FRUIT && global.ST_FRUIT.sprayDiary) || {}, _byId = {}, _cS = 0;
      Object.keys(_locS).forEach(function(c){ (_locS[c]||[]).forEach(function(x){ if(x && x.id) _byId[String(x.id)] = x; }); });
      Object.keys(sprayDiary).forEach(function(c){ (sprayDiary[c]||[]).forEach(function(s){ var lx=_byId[String(s.id)]; if(!lx) return;
        var any=false; ['water','equipment','active'].forEach(function(k){ if((s[k]==null||s[k]==='') && lx[k]!=null && lx[k]!==''){ s[k]=lx[k]; any=true; } }); if(any) _cS++; }); });
      if(_cS) _migNote('orchsprayparts', _cS);
    }
    // compliance: per-key user fields + children, to overlay onto app defaults in ai-auth
    var cDocs={}, cChecks={}, cReads={};
    (cd.data||[]).forEach(function(d){ (cDocs[d.item_key]=cDocs[d.item_key]||[]).push({name:d.name||'',kind:d.kind||'',added:d.added||'',id:d.local_id||undefined,path:d.path||undefined}); });
    (cc.data||[]).forEach(function(r){ var _c={date:r.check_date||'',note:r.note||''};
      if(r.check_iso) _c.iso=r.check_iso; if(r.ctype) _c.ctype=r.ctype; if(r.by_who) _c.by=r.by_who;
      if(r.att) _c.att=r.att;
      (cChecks[r.item_key]=cChecks[r.item_key]||[]).push(_c); });
    (cr.data||[]).forEach(function(r){ (cReads[r.item_key]=cReads[r.item_key]||[]).push({date:r.reading_date||'',m3:r.m3||''}); });   // reading_date is a display string; orSaveReading now writes a real one
    var comply={};
    (ci.data||[]).forEach(function(r){ var o={status:r.status||'',statusTag:r.status_tag||'',expiry:r.expiry||''}; if(r.log!=null) o.log=r.log;
      if(cDocs[r.item_key]) o.docs=cDocs[r.item_key]; if(cChecks[r.item_key]) o.checks=cChecks[r.item_key]; if(cReads[r.item_key]) o.readings=cReads[r.item_key];
      comply[r.item_key]=o; });
    return { blocks:blocks, pricing:pricing, sprayDiary:sprayDiary, removedSprays:removedSprays, harvest:harvest, removedHarvest:removedHarvest, comply:comply, market:(cfg.data&&cfg.data.orchard_market)||null };
  };

  var _orSnap=null, _orCfgSnap=null;
  var _orGate=Promise.resolve();   // serializes orchard saveAll (its delete-all+insert children would otherwise race into duplicate rows on rapid edits)
  const orchard = {
    canFix(){ return CAN_ORCH_FIX; },
    canFixHarvest(){ return CAN_HARV_FIX; },
    async saveAll(stf){
      if(!stf) return;
      const fid=farm.active(); if(!fid) return;
      // serialize: wait for any in-flight saveAll so the delete-all/insert children below never overlap
      var _prev=_orGate, _rel; _orGate=new Promise(function(r){ _rel=r; });
      try{ await _prev; }catch(e){}
      try {
      const snap=_orSnapOf(stf);
      if(snap===_orSnap) return true;
      const blocks=(stf.blocks||[]); const blockIds=blocks.map(function(b){return String(b.id);});
      await _sendChanged('orchard_blocks', blocks.map(function(b){return obToDb(b,fid);}));
      /* Blocks the farmer deleted. Scoped to blocks this device loaded, so a block
         added on the phone since is not destroyed by a tab that never saw it. */
      { var keepBl={}; blockIds.forEach(function(k){ keepBl[String(k)]=1; });
        var goneBl=_srvGone('orchard_blocks',keepBl,'local_id');
        if(goneBl && goneBl.length){ const e=(await client().from('orchard_blocks').delete()
              .eq('farm_id',fid).in('local_id',goneBl)).error; if(e) throw e; _srvForgetRows('orchard_blocks','local_id',goneBl); } }
      // block docs: replace-all (small metadata child set)
      var docRows=[]; blocks.forEach(function(b){ (b.docs||[]).forEach(function(d,i){
        var _r={farm_id:fid,block_local_id:String(b.id),name:d.name||null,kind:d.kind||null,added:d.added||null,sort_idx:i};
        /* The FILE lives in Storage; this carries only its path, plus the ref id so the
           Open link still resolves on a device that has never seen the local copy. */
        if(CAN_ORCH_DOCFILE){ _r.local_id=d.id||null; _r.path=d.path||null; }
        docRows.push(_r); }); });
      { const e=await replaceAllRows('orchard_block_docs',fid,docRows); if(e) throw e; }
      // pricing upsert + prune
      var pricing=stf.pricing||{}; var pkeys=Object.keys(pricing).filter(function(k){return blockIds.indexOf(String(k))>=0;});
      await _sendChanged('orchard_pricing', pkeys.map(function(k){return opToDb(k,pricing[k],fid);}), 'farm_id,block_local_id');
      { var keepPr={}; pkeys.forEach(function(k){ keepPr[String(k)]=1; });
        var gonePr=_srvGone('orchard_pricing',keepPr,'block_local_id');
        if(gonePr && gonePr.length){ const e=(await client().from('orchard_pricing').delete()
              .eq('farm_id',fid).in('block_local_id',gonePr)).error; if(e) throw e; _srvForgetRows('orchard_pricing','block_local_id',gonePr); } }
      // pricing others: replace-all
      var othRows=[]; pkeys.forEach(function(k){ ((pricing[k]&&pricing[k].others)||[]).forEach(function(o,i){ othRows.push({farm_id:fid,block_local_id:String(k),label:o.label||null,amt:_n(o.amt),sort_idx:i}); }); });
      { const e=await replaceAllRows('orchard_pricing_others',fid,othRows); if(e) throw e; }
      // sprays append-only (assign ids if missing so upsert is stable)
      var sprayRows=[]; var sd=stf.sprayDiary||{}; Object.keys(sd).forEach(function(cat){ (sd[cat]||[]).forEach(function(s){ if(!s.id) s.id='os'+Date.now().toString(36)+Math.random().toString(36).slice(2,6); sprayRows.push(osToDb(s,cat,fid)); }); });
      (stf.removedSprays||[]).forEach(function(s){ if(s&&s.id) sprayRows.push(osToDb(s, s.cropcat||null, fid)); });
      if(sprayRows.length) await _upsertSplit('orchard_sprays', sprayRows);
      var harvRows=[]; (stf.harvest||[]).forEach(function(h){ if(!h.id) h.id='oh'+Date.now().toString(36)+Math.random().toString(36).slice(2,6); harvRows.push(ohToDb(h,fid)); });
      (stf.removedHarvest||[]).forEach(function(h){ if(h && h.id) harvRows.push(ohToDb(h,fid)); });
      if(harvRows.length) await _upsertSplit('orchard_harvest', harvRows);
      // compliance: items upsert + prune; docs/checks/readings replace-all per farm
      var comply=stf.comply||{}; var ckeys=Object.keys(comply);
      await _sendChanged('orchard_compliance_items', ckeys.map(function(k){return ociToDb(k,comply[k],fid);}), 'farm_id,item_key');
      { var keepCi={}; ckeys.forEach(function(k){ keepCi[String(k)]=1; });
        var goneCi=_srvGone('orchard_compliance_items',keepCi,'item_key');
        if(goneCi && goneCi.length){ const e=(await client().from('orchard_compliance_items').delete()
              .eq('farm_id',fid).in('item_key',goneCi)).error; if(e) throw e; _srvForgetRows('orchard_compliance_items','item_key',goneCi); } }
      var cdRows=[]; ckeys.forEach(function(k){ ((comply[k]&&comply[k].docs)||[]).forEach(function(d,i){
        var _c={farm_id:fid,item_key:k,name:d.name||null,kind:d.kind||null,added:d.added||null,sort_idx:i};
        if(CAN_ORCH_DOCFILE){ _c.local_id=d.id||null; _c.path=d.path||null; }
        cdRows.push(_c); }); });
      { const e=await replaceAllRows('orchard_compliance_docs',fid,cdRows); if(e) throw e; }
      var ccRows=[]; ckeys.forEach(function(k){ ((comply[k]&&comply[k].checks)||[]).forEach(function(c,i){
        var _cc={farm_id:fid,item_key:k,check_date:c.date||null,note:c.note||null,sort_idx:i};
        /* check_date holds a DISPLAY string ("12 Aug") with no year, so on its own it
           cannot order or season-filter an audit trail. check_iso carries the real date.
           att is the evidence document — the whole point of logging a check. */
        /* check_iso is a DATE column. One malformed value would fail the insert and take
           every other orchard row down with it, so anything that is not a clean
           YYYY-MM-DD goes as null rather than risking the whole save. */
        if(CAN_ORCH_CHKMETA){ _cc.check_iso=(/^\d{4}-\d{2}-\d{2}$/.test(String(c.iso||'')))?c.iso:null;
          _cc.ctype=c.ctype||null; _cc.by_who=c.by||null; }
        if(CAN_ORCH_ATT){ _cc.att=c.att||null; }
        ccRows.push(_cc); }); });
      { const e=await replaceAllRows('orchard_compliance_checks',fid,ccRows); if(e) throw e; }
      var crRows=[]; ckeys.forEach(function(k){ ((comply[k]&&comply[k].readings)||[]).forEach(function(rd,i){ crRows.push({farm_id:fid,item_key:k,reading_date:rd.date||null,m3:rd.m3||null,sort_idx:i}); }); });
      { const e=await replaceAllRows('orchard_compliance_readings',fid,crRows); if(e) throw e; }
      _orSnap=snap;
      return true;
      } finally { _rel(); }
    },
    async saveConfig(stf){
      if(!stf) return;
      const fid=farm.active(); if(!fid) return;
      const snap=_orCfgSnapOf(stf);
      if(snap===_orCfgSnap) return;
      const e=(await client().from('farms').update({ orchard_market:stf.market||null }).eq('id',fid)).error;
      if(e) throw e;
      _orCfgSnap=snap;
      return true;
    }
  };

  // ---- PLANNING (forecast crop lines + livestock events) — relational -------
  // ST_PLAN.crops[] : forecast lines (linked to a crop land via link_id, or manual).
  // ST_PLAN.events[]: livestock events; herd_local_id is a soft ref to a herd, same
  // pattern as livestock_moves/treatments. UI state (view/tab/months) is transient.
  function planCropToDb(c,fid,i){ var row=_planCropToDbBase(c,fid,i); if(CAN_PLANCROP_PLAN) row.plan=_cropPlanOut(c); return row; }   /* -495 */
  function _planCropToDbBase(c,fid,i){ return { farm_id:fid, crop:c.crop||null, field:c.field||null, ha:(c.ha!=null&&c.ha!=='')?Number(c.ha):null, plant:c.plant||null, harvest:c.harvest||null, yield_val:(c.yield!=null&&c.yield!=='')?Number(c.yield):null, price:(c.price!=null&&c.price!=='')?Number(c.price):null, input_cost:(c.inputCost!=null&&c.inputCost!=='')?Number(c.inputCost):null, other_cost:(c.otherCost!=null&&c.otherCost!=='')?Number(c.otherCost):null, repeat:c.repeat||null, link_id:c.linkId||null, in_forecast:(c.inForecast===false)?false:true, sort_idx:i }; }
  function planCropFromDb(r){ var c={ crop:r.crop||'', field:r.field||'', ha:Number(r.ha)||0, plant:r.plant||'', harvest:r.harvest||'', yield:Number(r.yield_val)||0, price:Number(r.price)||0, inputCost:Number(r.input_cost)||0, otherCost:Number(r.other_cost)||0, repeat:r.repeat||'none' }; if(r.link_id) c.linkId=r.link_id; if(r.in_forecast===false) c.inForecast=false; if(r.plan!=null) _cropPlanIn(c, r.plan); return c; }
  function planEvtToDb(e,fid,i){ var row = { farm_id:fid, herd_local_id:(e.herdId!=null)?String(e.herdId):null, species:e.species||null, animal:e.animal||null, icon:e.icon||null, descr:e.desc||null, type:e.type||null, month:e.month||null, qty:(e.qty!=null&&e.qty!=='')?Number(e.qty):null, unit:e.unit||null, price:(e.price!=null&&e.price!=='')?Number(e.price):null, recur:e.recur||null, notes:e.notes||null, use_market:!!e.useMarket, done:!!e.done, sort_idx:i };
    if(CAN_PLANEVT_FC) row.in_forecast = (e.inForecast===false) ? false : true;
    return row; }
  /* in_forecast: false = "not confirmed yet" (a herd plan's lines stay out of the forecast until the
     herd is bought). null is a row written before the column existed, and those were in the forecast,
     so null reads as true. -485: the herd plan's own marker (_hp) has no column; its lines are known
     by their "Plan: " name and "From Herd/flock Plan" note, so the marker is put back here - without
     it, confirming or deleting a planned herd after a reload could not find its lines. */
  function planEvtFromDb(r){ var e = { herdId:_numIf(r.herd_local_id), species:r.species||'', animal:r.animal||'', icon:r.icon||'', desc:r.descr||'', type:r.type||'sell', month:r.month||'', qty:Number(r.qty)||0, unit:r.unit||'head', price:Number(r.price)||0, recur:r.recur||'annual', notes:r.notes||'', useMarket:!!r.use_market, done:!!r.done, inForecast:(r.in_forecast===false)?false:true };
    if(/^Plan: /.test(e.desc) && /From (Herd|flock) Plan/i.test(e.notes)) e._hp = true;
    return e; }
  /* Tables whose load dropped repeated copies: the caller saves once after the first
     load so the server loses them too, instead of waiting for the farmer's next edit. */
  load.healed = function(){ var o={}; Object.keys(_HEALED).forEach(function(k){ o[k]=_HEALED[k]; }); return o; };
  load.plan = async function(farmId){
    farmId = farmId || farm.active();
    const [pc,pe] = await Promise.all([
      selectAll(() => client().from('plan_crops').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('plan_events').select('*').eq('farm_id',farmId).order('sort_idx'))
    ]);
    for(const r of [pc,pe]) if(r&&r.error) throw r.error;
    /* Noted BEFORE the empty-plan early return below: "loaded, and there was nothing"
       is a different fact from "never looked", and only the first one entitles a save
       to replace what is on the server. */
    _srvNote('plan_crops', (pc&&pc.data)); _srvNote('plan_events', (pe&&pe.data));
    var cropRows=(pc&&pc.data)||[], evtRows=(pe&&pe.data)||[];
    // null when the farm has never saved a plan — caller drops the demo + seeds from lands.
    if(!cropRows.length && !evtRows.length) return null;
    /* A line tied to a crop field is ONE line per field: cropFindPlanLine only ever
       updates the first, so any later copy sits in the forecast unedited and counted
       twice. Copies left by the replace-all doubling differ (other costs 0 on one, filled
       on the other), so the whole-set collapse cannot see them - the first one is kept,
       being the one the field has been updating. */
    var seenLink=Object.create(null), crops=cropRows.map(planCropFromDb).filter(function(c){
      /* -539: one line per field PER SEASON. A crop planned ahead for next season shares its field's link, and was dropped here as
         a copy; the next save of the plan then deleted it on the server. */
      if(!c.linkId) return true; var fy=null; try{ fy=global.planLabelFY ? global.planLabelFY(c.plant) : null; }catch(e){}
      var k=c.linkId+'|'+(fy==null ? (String(c.plant||'').match(/\d{4}/)||[''])[0] : fy); if(seenLink[k]) return false; seenLink[k]=1; return true; });
    if(CAN_PLANCROP_PLAN && _migOnce('bmbpay_plancrops')) _bmbPushNote('plan', _bmbCarry(crops, global.ST_PLAN && global.ST_PLAN.crops, _plKey, _BMB_CROP_KEYS.concat(['plan'])));   /* -495: once */
    return { crops:crops, events:evtRows.map(planEvtFromDb) };
  };
  var _planSnap=null;
  var _planGate=Promise.resolve();   // serializes plan saveAll (plan_crops/plan_events are delete-all+insert)
  const plan = {
    // crops + events both replace-all (small per-farm sets; sort_idx preserves order)
    async saveAll(stp){
      if(!stp) return;
      const fid=farm.active(); if(!fid) return;
      var _prev=_planGate, _rel; _planGate=new Promise(function(r){ _rel=r; });
      try{ await _prev; }catch(e){}
      try {
      const crops=(stp.crops||[]), events=(stp.events||[]);
      const snap=JSON.stringify({c:crops,e:events});
      if(snap===_planSnap) return true;
      { var _pcRows=crops.map(function(c,i){ return planCropToDb(c,fid,i); });
        const e=await replaceAllRows('plan_crops',fid,_pcRows); if(e) throw e; }
      { var _peRows=events.map(function(ev,i){ return planEvtToDb(ev,fid,i); });
        const e=await replaceAllRows('plan_events',fid,_peRows); if(e) throw e; }
      _planSnap=snap;
      return true;
      } finally { _rel(); }
    }
  };

  // ==========================================================================
  // WORKERS / PAYROLL — Option A relational (8 tables). Persists the numbers
  // the app produced / the farmer entered. NO tax math here (PAYE/UIF/SDL are
  // computed in index.html). Maps app keys <-> db columns (e.g. sun->sunday,
  // ph->holiday hours). Deferred this pass (logged): compliance sub-state
  // (uifPayments[], coida, hours config, doc tracking) and contractTemplate.extra.
  // ==========================================================================
  function wkrToDb(w, fid){ var row = { farm_id:fid, local_id:String(w.id),
    name:w.name||null, role:w.role||null, worker_type:w.type||null, start_date:w.start||null,
    on_farm:!!w.onFarm, id_no:w.idNo||null, basis:w.basis||null,
    amt:(w.amt!=null&&w.amt!=='')?Number(w.amt):null,
    hours_week:(w.hoursWeek!=null&&w.hoursWeek!=='')?parseInt(w.hoursWeek,10):null,
    hours_day:(w.hoursDay!=null&&w.hoursDay!=='')?parseInt(w.hoursDay,10):null,
    uif:(w.uif!=null)?!!w.uif:null, uif_no:w.uifNo||null, uif_exempt:!!w.uifExempt, works_sundays:!!w.worksSundays,
    contract_status:w.contract||null, activity:w.activity||null,
    leave_annual:(w.leave&&w.leave.annual!=null)?Number(w.leave.annual):null,
    leave_sick:(w.leave&&w.leave.sick!=null)?Number(w.leave.sick):null,
    leave_family:(w.leave&&w.leave.family!=null)?Number(w.leave.family):null,
    housing_deduction:(w.housing&&w.housing.deduction!=null)?Number(w.housing.deduction):null,
    adv_owing:(w.adv&&w.adv.owing!=null)?Number(w.adv.owing):null,
    adv_per_pay:(w.adv&&w.adv.perPay!=null)?Number(w.adv.perPay):null,
    adv_reason:(w.adv&&w.adv.reason)||null,
    adv_consent:(w.adv&&w.adv.consent!=null)?!!w.adv.consent:null,
    fund_on:(w.fund&&w.fund.on!=null)?!!w.fund.on:null,
    fund_where:(w.fund&&w.fund.where)||null, fund_scheme:(w.fund&&w.fund.scheme)||null,
    fund_freq:(w.fund&&w.fund.freq)||null,
    fund_per_pay:(w.fund&&w.fund.perPay!=null)?Number(w.fund.perPay):null,
    fund_balance:(w.fund&&w.fund.balance!=null)?Number(w.fund.balance):null,
    fund_consent:(w.fund&&w.fund.consent!=null)?!!w.fund.consent:null };
    /* The cellphone a payslip goes to, the worker's okay for WhatsApp and the day it was
       given, and the payslip's language. Sent only once the columns exist. */
    if(CAN_WORKER_PHONE){ row.phone=w.phone||null; row.payslip_whatsapp_ok=!!w.waOk;
      row.payslip_whatsapp_on=(w.waOk&&w.waOn)?w.waOn:null; row.payslip_lang=(w.slipLang==='af')?'af':(w.slipLang==='en'?'en':null); }
    /* A family member / connected person: the one ETI condition the app cannot work out. */
    if(CAN_WKR_ETI){ row.eti_excluded=!!w.etiExcluded; }
    if(CAN_WKR_MED){ row.med_aid_people=Math.max(0,parseInt(w.medAidPeople,10)||0); row.sole_employer=!!w.soleEmployer; }
    /* -485 (5a F11 / D12): the leaving date. A date column, so only a clean YYYY-MM-DD goes. */
    if(CAN_WKR_END){ row.end_date=(/^\d{4}-\d{2}-\d{2}$/.test(String(w.end||'')))?String(w.end):null; }
    return row; }
  function wkrFromDb(r){ var w={ id:r.local_id, name:r.name||'', role:r.role||'', type:r.worker_type||'',
    start:r.start_date||'', onFarm:!!r.on_farm, idNo:r.id_no||'', basis:r.basis||'month',
    amt:Number(r.amt)||0, hoursWeek:(r.hours_week!=null)?Number(r.hours_week):45,
    hoursDay:(r.hours_day!=null)?Number(r.hours_day):8, uif:(r.uif!=null)?!!r.uif:true,
    uifNo:r.uif_no||'', uifExempt:!!r.uif_exempt, worksSundays:!!r.works_sundays, contract:r.contract_status||'missing', activity:r.activity||'' };
    if(r.eti_excluded!==undefined) w.etiExcluded=!!r.eti_excluded;
    if(r.med_aid_people!==undefined && r.med_aid_people!==null) w.medAidPeople=Number(r.med_aid_people)||0;
    if(r.sole_employer!==undefined) w.soleEmployer=!!r.sole_employer;
    if(r.phone) w.phone=r.phone;
    if(r.payslip_whatsapp_ok){ w.waOk=true; if(r.payslip_whatsapp_on) w.waOn=r.payslip_whatsapp_on; }
    if(r.payslip_lang) w.slipLang=r.payslip_lang;
    if(r.end_date) w.end=String(r.end_date).slice(0,10);
    if(r.leave_annual!=null||r.leave_sick!=null||r.leave_family!=null){ w.leave={annual:(r.leave_annual!=null)?Number(r.leave_annual):null,sick:(r.leave_sick!=null)?Number(r.leave_sick):null,family:(r.leave_family!=null)?Number(r.leave_family):null};   /* -530: a blank stays blank */ }
    if(r.housing_deduction!=null) w.housing={deduction:Number(r.housing_deduction)};
    if(r.adv_owing!=null||r.adv_per_pay!=null||r.adv_reason||r.adv_consent!=null){ w.adv={owing:Number(r.adv_owing)||0,perPay:Number(r.adv_per_pay)||0,reason:r.adv_reason||'',consent:!!r.adv_consent}; } else { w.adv=null; }
    if(r.fund_on!=null||r.fund_balance!=null||r.fund_per_pay!=null){ w.fund={on:!!r.fund_on,where:r.fund_where||'hold',scheme:r.fund_scheme||'',freq:r.fund_freq||'month',perPay:Number(r.fund_per_pay)||0,balance:Number(r.fund_balance)||0,consent:!!r.fund_consent}; } else { w.fund=null; }
    return w; }
  function wkSettToDb(stw, fid){ var ct=stw.contractTemplate||{}; var o={ farm_id:fid,
    nmw_rate:(stw.nmwRate!=null)?Number(stw.nmwRate):null,
    hours_week:(stw.hoursWeek!=null)?parseInt(stw.hoursWeek,10):null,
    tax_threshold:(stw.taxThreshold!=null)?parseInt(stw.taxThreshold,10):null,
    sdl_registered:!!(stw.compliance&&stw.compliance.sdlRegistered),
    contract_brk:ct.brk||null, contract_days:ct.days||null, contract_payday:ct.payday||null,
    contract_method:ct.method||null, contract_prob:ct.prob||null };
    /* -485 (5a C05): the contract builder's switches (overtime, 13th cheque, the conduct clauses ...)
       as JSON, the same {rates, extra} shape the UK writes. SA keeps no per-worker contract rates, so
       `rates` is only carried through when another device put some there. */
    if(CAN_WKS_EXTRA) o.contract_extra=JSON.stringify({ rates:(stw.contractRates&&typeof stw.contractRates==='object')?stw.contractRates:{}, extra:(ct.extra&&typeof ct.extra==='object')?ct.extra:null });
    return o; }
  function wkSettApply(stw, r){ if(!r) return;
    if(r.contract_extra){
      try{ var cx=(typeof r.contract_extra==='string')?JSON.parse(r.contract_extra):r.contract_extra;
        if(cx && cx.rates && typeof cx.rates==='object' && Object.keys(cx.rates).length) stw.contractRates=cx.rates;
        if(cx && cx.extra && typeof cx.extra==='object'){ stw.contractTemplate=stw.contractTemplate||{}; stw.contractTemplate.extra=cx.extra; }
      }catch(e){}
    }
    if(r.nmw_rate!=null) stw.nmwRate=Number(r.nmw_rate);
    if(r.hours_week!=null) stw.hoursWeek=Number(r.hours_week);
    if(r.tax_threshold!=null) stw.taxThreshold=Number(r.tax_threshold);
    stw.compliance=stw.compliance||{}; stw.compliance.sdlRegistered=!!r.sdl_registered;
    if(r.contract_brk||r.contract_days||r.contract_payday||r.contract_method||r.contract_prob){
      stw.contractTemplate=Object.assign(stw.contractTemplate||{},{ brk:r.contract_brk||undefined, days:r.contract_days||undefined, payday:r.contract_payday||undefined, method:r.contract_method||undefined, prob:r.contract_prob||undefined }); } }
  function wkLedgerRows(stw, fid){ var rows=[]; (stw.workers||[]).forEach(function(w){ (w.ledger||[]).forEach(function(e,i){ rows.push({ farm_id:fid, worker_local_id:String(w.id), entry_date:e.date||null, kind:e.kind||null, amt:(e.amt!=null)?Number(e.amt):null, note:e.note||null, sort_idx:i }); }); }); return rows; }
  function wkLeaveRows(stw, fid){ var rows=[]; (stw.workers||[]).forEach(function(w){ (w.leaveLog||[]).forEach(function(e,i){ rows.push({ farm_id:fid, worker_local_id:String(w.id), leave_type:e.type||null, days:(e.days!=null)?Number(e.days):null, log_date:e.date||null, sort_idx:i }); }); }); return rows; }
  function wkDocRows(stw, fid){ var rows=[]; (stw.workers||[]).forEach(function(w){ (w.docs||[]).forEach(function(d,i){ rows.push({ farm_id:fid, worker_local_id:String(w.id), doc_id:d.id||null, name:d.name||null, doc_type:d.type||null, mime:d.mime||null, size:(d.size!=null)?parseInt(d.size,10):null, added_date:d.date||null, url:d.url||null, sort_idx:i }); }); }); return rows; }   // metadata only; blob deferred to Storage
  function wkPayrollRows(stw, fid){ var by={};
    function ensure(L,wid){ var k=L+'\u0000'+wid; var r=by[k]; if(!r){ r=by[k]={ farm_id:fid, period_label:L, worker_local_id:String(wid), paye:0, bonus:0, sunday:0, holiday:0, seasonal_days:0 }; } return r; }
    var P=stw.paye||{}; Object.keys(P).forEach(function(L){ var m=P[L]||{}; Object.keys(m).forEach(function(wid){ ensure(L,wid).paye=Number(m[wid])||0; }); });
    var B=stw.bonus||{}; Object.keys(B).forEach(function(L){ var m=B[L]||{}; Object.keys(m).forEach(function(wid){ ensure(L,wid).bonus=Number(m[wid])||0; }); });
    var E=stw.extra||{}; Object.keys(E).forEach(function(L){ var m=E[L]||{}; Object.keys(m).forEach(function(wid){ var e=m[wid]||{}; var r=ensure(L,wid); r.sunday=Number(e.sun)||0; r.holiday=Number(e.ph)||0;
      /* -485 (5a F11): a part-month day count the farmer changed; null = the month as worked out. */
      if(CAN_PE_PARTDAYS) r.part_days=(e.days!=null && e.days!=='' && isFinite(Number(e.days))) ? Math.max(0, Math.round(Number(e.days))) : null; }); });
    /* Every row carries the column once it exists, so a row without an override says null rather
       than leaving another device's figure in place. */
    if(CAN_PE_PARTDAYS) Object.keys(by).forEach(function(k){ if(!('part_days' in by[k])) by[k].part_days=null; });
    var S=stw.seasonal||{}; Object.keys(S).forEach(function(L){ var m=S[L]||{}; Object.keys(m).forEach(function(wid){ ensure(L,wid).seasonal_days=Number(m[wid])||0; }); });
    return Object.keys(by).map(function(k){ return by[k]; }); }
  function wkPayrollToMaps(rows){ var paye={},bonus={},extra={},seasonal={};
    (rows||[]).forEach(function(r){ var L=r.period_label, wid=r.worker_local_id;
      if(r.paye){ (paye[L]=paye[L]||{})[wid]=Number(r.paye); }
      if(r.bonus){ (bonus[L]=bonus[L]||{})[wid]=Number(r.bonus); }
      if(r.sunday||r.holiday){ var e=(extra[L]=extra[L]||{})[wid]=(extra[L][wid]||{}); if(r.sunday)e.sun=Number(r.sunday); if(r.holiday)e.ph=Number(r.holiday); }
      if(r.part_days!=null){ var e2=(extra[L]=extra[L]||{})[wid]=(extra[L][wid]||{}); e2.days=Number(r.part_days); }
      if(r.seasonal_days){ (seasonal[L]=seasonal[L]||{})[wid]=Number(r.seasonal_days); } });
    return { paye:paye, bonus:bonus, extra:extra, seasonal:seasonal }; }
  function payRunToDb(r, fid){ var row = { farm_id:fid, local_id:String(r.id), label:r.label||null, kind:r.kind||null, net:(r.net!=null)?Number(r.net):null, gross:(r.gross!=null)?Number(r.gross):null, uif:(r.uif!=null)?Number(r.uif):null, run_date:r.date||null, seasonal:!!r.seasonal };
    if(CAN_PAYRUN_META){ row.source=r.source||null; row.block=r.block||null;
      row.per_picker=(r.perPicker!=null&&r.perPicker!=='')?Number(r.perPicker):null; }
    return row; }
  function payRunFromDb(r){ var o={ id:r.local_id, label:r.label||'', kind:r.kind||'', net:Number(r.net)||0, date:r.run_date||'' }; if(r.gross!=null)o.gross=Number(r.gross); if(r.uif!=null)o.uif=Number(r.uif); if(r.seasonal)o.seasonal=true;
    if(r.source)o.source=r.source; if(r.block)o.block=r.block;
    if(r.per_picker!=null)o.perPicker=Number(r.per_picker);
    return o; }
  /* A kept payslip: written once when its pay run is posted, then only its status moves
     (issued -> withdrawn on undo -> replaced when the month is posted again). `snap` is
     the whole printed page, so nothing a later edit does to the worker can change it. */
  function payslipToDb(p, fid){ return { farm_id:fid, local_id:String(p.id), run_local_id:String(p.runId),
    worker_local_id:String(p.wid), period_label:p.label||'', seasonal:!!p.seasonal, status:p.status||'issued',
    replaced_by:p.replacedBy||null, kept_on:p.keptOn||null,
    gross:(p.snap&&p.snap.gross!=null)?Number(p.snap.gross):null, net:(p.snap&&p.snap.net!=null)?Number(p.snap.net):null,
    snap:p.snap||{} }; }
  function payslipFromDb(r){ return { id:r.local_id, runId:r.run_local_id, wid:r.worker_local_id, label:r.period_label||'',
    seasonal:!!r.seasonal, status:r.status||'issued', replacedBy:r.replaced_by||null, keptOn:r.kept_on||'', snap:r.snap||{} }; }
  /* Written by the PHONE only: the farmer's answer to "did it reach Sipho?". Read here. */
  function payslipSendFromDb(r){ return { uid:r.client_uid, slip:r.payslip_local_id, wid:r.worker_local_id||'',
    outcome:r.outcome||'sent', at:r.sent_at||r.created_at||'' }; }
  function payAppliedRows(stw, fid){ var rows=[]; (stw.payRuns||[]).forEach(function(r){ (r.applied||[]).forEach(function(a){ rows.push({ farm_id:fid, run_local_id:String(r.id), worker_local_id:String(a.wid), adv_repaid:(a.advRepay!=null)?Number(a.advRepay):0, savings_in:(a.savings!=null)?Number(a.savings):0 }); }); }); return rows; }

  load.workers = async function(farmId){
    farmId = farmId || farm.active();
    /* Every one of these except the settings row grows without bound: the ledger
       and pay_run_applied carry one row per worker per pay period, so twenty
       workers paid weekly cross PostgREST's 1000-row cap inside two seasons and
       the load would silently return only the first page. That is the same fault
       selectAll() was written for on transactions — and it matters more here,
       because these rows feed the SARS submission. worker_settings is one row a
       farm and is left as a plain select. */
    /* -490 (B9 item 4): the kept payslips are read with the rest (CAN_PAYSLIPS is known - the probe ran
       before any relational load), not after the first eight answers. */
    const psP = CAN_PAYSLIPS ? Promise.all([
        selectAll(() => client().from('payslips').select('*').eq('farm_id',farmId).order('created_at')),
        selectAll(() => client().from('payslip_sends').select('*').eq('farm_id',farmId).order('sent_at'))
      ]) : null;
    if (psP) psP.catch(function(){});
    const [wk,st,lg,lv,dc,pe,pr,pa] = await Promise.all([
      selectAll(() => client().from('workers').select('*').eq('farm_id',farmId).order('created_at')),
      client().from('worker_settings').select('*').eq('farm_id',farmId),
      selectAll(() => client().from('worker_ledger').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('worker_leave_log').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('worker_docs').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('payroll_entries').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('pay_runs').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('pay_run_applied').select('*').eq('farm_id',farmId))
    ]);
    for(const r of [wk,st,lg,lv,dc,pe,pr,pa]) if(r&&r.error) throw r.error;
    /* Kept payslips and what the phone sent. Only when the tables exist; otherwise the
       result carries neither and the device keeps what it holds. */
    var ps=null, sd=null;
    if(psP){
      const [a,b] = await psP;
      if(a&&a.error) throw a.error; if(b&&b.error) throw b.error;
      ps=(a.data||[]).map(payslipFromDb); sd=(b.data||[]).map(payslipSendFromDb);
    }
    _srvNote('workers', wk.data);            _srvNote('worker_ledger', lg.data);
    _srvNote('worker_leave_log', lv.data);   _srvNote('worker_docs', dc.data);
    _srvNote('payroll_entries', pe.data);    _srvNote('pay_runs', pr.data);
    _srvNote('pay_run_applied', pa.data);
    var workers=(wk.data||[]).map(wkrFromDb);
    var byW={}; workers.forEach(function(w){ byW[String(w.id)]=w; });
    (lg.data||[]).forEach(function(r){ var w=byW[r.worker_local_id]; if(w){ (w.ledger=w.ledger||[]).push({date:r.entry_date||'',kind:r.kind||'',amt:Number(r.amt)||0,note:r.note||''}); } });
    (lv.data||[]).forEach(function(r){ var w=byW[r.worker_local_id]; if(w){ (w.leaveLog=w.leaveLog||[]).push({type:r.leave_type||'',days:Number(r.days)||0,date:r.log_date||''}); } });
    (dc.data||[]).forEach(function(r){ var w=byW[r.worker_local_id]; if(w){ (w.docs=w.docs||[]).push({id:r.doc_id||('d'+r.id),name:r.name||'',type:r.doc_type||'',mime:r.mime||'',size:Number(r.size)||0,date:r.added_date||'',url:r.url||''}); } });
    var payRuns=(pr.data||[]).map(payRunFromDb);
    var byRun={}; (pa.data||[]).forEach(function(r){ (byRun[r.run_local_id]=byRun[r.run_local_id]||[]).push({wid:r.worker_local_id,advRepay:Number(r.adv_repaid)||0,savings:Number(r.savings_in)||0}); });
    payRuns.forEach(function(r){ if(byRun[r.id]) r.applied=byRun[r.id]; });
    var out={ workers:workers, settingsRow:(st.data&&st.data[0])||null, payroll:wkPayrollToMaps(pe.data||[]), payRuns:payRuns };
    if(ps){ out.payslips=ps; out.payslipSends=sd; }
    return out;
  };

  var _wkSnap=null;
  /* -530: what each part of the workers' data last sent (JSON of its rows) */
  var _wkPart={};
  function _wkPartsOf(stw,fid){ var mk=function(rows){ return { rows:rows, j:JSON.stringify(rows) }; };
    return { sett:mk(wkSettToDb(stw,fid)), workers:mk((stw.workers||[]).map(function(w){return wkrToDb(w,fid);})),
             ledger:mk(wkLedgerRows(stw,fid)), leave:mk(wkLeaveRows(stw,fid)), docs:mk(wkDocRows(stw,fid)),
             payroll:mk(wkPayrollRows(stw,fid)), runs:mk((stw.payRuns||[]).map(function(r){return payRunToDb(r,fid);})),
             applied:mk(payAppliedRows(stw,fid)), slips:mk((stw.payslips||[]).map(function(p){return payslipToDb(p,fid);})) }; }
  const workersSave = {
    apply: wkSettApply,
    async saveAll(stw){
      if(!stw) return;
      const fid=farm.active(); if(!fid) return;
      const snap=_wkSnapOf(stw);
      if(snap===_wkSnap) return;
      /* -530: one change writes only what it changed. Each part of the workers' data remembers what it last sent (and, after a
         load, what the server holds - markLoaded); a part that is the same is not sent, and the tables kept row by row
         (workers, pay runs, payroll entries) send only the rows that differ. */
      var P=_wkPartsOf(stw,fid), same=function(k){ return _wkPart[k]!=null && _wkPart[k]===P[k].j; };
      if(!same('sett')){ const e=(await client().from('worker_settings').upsert(P.sett.rows,{onConflict:'farm_id'})).error; if(e) throw e; _wkPart.sett=P.sett.j; }
      if(!same('workers')){ var wsS=_gridChanged('workers', P.workers.rows); if(wsS.length){ const e=(await client().from('workers').upsert(wsS,{onConflict:'farm_id,local_id'})).error; if(e) throw e; } _wkPart.workers=P.workers.j; }
      if(!same('ledger')){ const e=await replaceAllRows('worker_ledger',fid,P.ledger.rows); if(e) throw e; _wkPart.ledger=P.ledger.j; }
      if(!same('leave')){ const e=await replaceAllRows('worker_leave_log',fid,P.leave.rows); if(e) throw e; _wkPart.leave=P.leave.j; }
      if(!same('docs')){ const e=await replaceAllRows('worker_docs',fid,P.docs.rows); if(e) throw e; _wkPart.docs=P.docs.j; }
      if(!same('payroll')){ var peS=_gridChanged('payroll_entries', P.payroll.rows); if(peS.length){ const e=(await client().from('payroll_entries').upsert(peS,{onConflict:'farm_id,period_label,worker_local_id'})).error; if(e) throw e; } _wkPart.payroll=P.payroll.j; }
      if(!same('runs')){ var prS=_gridChanged('pay_runs', P.runs.rows); if(prS.length){ const e=(await client().from('pay_runs').upsert(prS,{onConflict:'farm_id,local_id'})).error; if(e) throw e; } _wkPart.runs=P.runs.j; }
      if(!same('applied')){ const e=await replaceAllRows('pay_run_applied',fid,P.applied.rows); if(e) throw e; _wkPart.applied=P.applied.j; }
      /* Upsert only, never a prune: a kept payslip is a record that was handed to a worker. */
      if(CAN_PAYSLIPS && P.slips.rows.length && !same('slips')){
        const e=(await client().from('payslips').upsert(P.slips.rows,{onConflict:'farm_id,local_id'})).error; if(e) throw e; _wkPart.slips=P.slips.j; }
      _wkSnap=snap;
      return true;
    },
    async removePayRun(localId){
      const fid=farm.active(); if(!fid||localId==null) return; _wkPart={};
      { const e=(await client().from('pay_run_applied').delete().eq('farm_id',fid).eq('run_local_id',String(localId))).error; if(e) throw e; }
      { const e=(await client().from('pay_runs').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; }
      _srvForgetRows('pay_runs','local_id',[String(localId)]); _wkSnap=null; return true;
    },
    async removeWorker(localId){
      const fid=farm.active(); if(!fid||localId==null) return; _wkPart={};
      const wl=String(localId);
      { const e=(await client().from('worker_ledger').delete().eq('farm_id',fid).eq('worker_local_id',wl)).error; if(e) throw e; }
      { const e=(await client().from('worker_leave_log').delete().eq('farm_id',fid).eq('worker_local_id',wl)).error; if(e) throw e; }
      { const e=(await client().from('worker_docs').delete().eq('farm_id',fid).eq('worker_local_id',wl)).error; if(e) throw e; }
      { const e=(await client().from('workers').delete().eq('farm_id',fid).eq('local_id',wl)).error; if(e) throw e; }
      _srvForgetRows('workers','local_id',[wl]); _wkSnap=null; return true;
    }
  };


  // ---- SETTINGS / FARM PROFILE ---------------------------------------------
  // All on the farms row (name/owner/province/ha/type/fy/lang already existed;
  // vat_registered/tax_number/vat_number added by settings_profile_schema.sql).
  /* ---- SETTINGS: send only what changed, never write over a newer row ----------------
     Every save used to send all of the farm's settings, every time, so a device that had
     not refreshed wrote its own older copy over whatever another device had changed. Now
     each field is compared with what the SERVER last confirmed (seeded whenever the farm
     row is read), only the differences are sent, and each write carries the row version
     this device last saw. If this device is behind, the server keeps its own row and says
     nothing (guard_updated_at) - so every write reads back what was kept: when the server
     kept its own, this device re-reads the row, keeps only the fields the FARMER changed
     here, and sends those once more. The other device's fields are left alone. */
  /* What the server last confirmed, kept per farm ON THIS DEVICE. In memory only, it was empty
     at the start of a session - so the first save after an app open (the catch-up) had nothing to
     compare against and sent every field, unconditionally, which is exactly the cross-device
     overwrite this is meant to stop (seen live, 16 Sep 2026). Persisted, it tells this device which
     fields the FARMER changed here while it was closed. */
  var _profAck = null, _profAckFarm = null;
  function _profAckKey(){ var fid = farm.active(); return fid ? SYNC_KEY.replace('unsent', 'ack') + fid : null; }
  function _profAckGet(){
    var fid = farm.active();
    if(_profAck && _profAckFarm === fid) return _profAck;
    _profAckFarm = fid; _profAck = null;
    try{ var k = _profAckKey(), raw = k ? localStorage.getItem(k) : null; if(raw) _profAck = JSON.parse(raw); }catch(e){ _profAck = null; }
    return _profAck;
  }
  function _profAckClear(){ try{ var k = _profAckKey(); if(k) localStorage.removeItem(k); }catch(e){} _profAck = null; }
  function _stableJson(v){
    if(v === null || typeof v !== 'object') return JSON.stringify(v);
    if(Array.isArray(v)) return '[' + v.map(_stableJson).join(',') + ']';
    return '{' + Object.keys(v).sort().map(function(k){ return JSON.stringify(k) + ':' + _stableJson(v[k]); }).join(',') + '}';
  }
  function _profSameValue(a, b){
    if(a === b) return true;
    if(a == null || b == null) return (a == null && b == null);
    if(typeof a === 'object' || typeof b === 'object') return _stableJson(a) === _stableJson(b);
    /* The server hands a timestamp back in its own format ('...T18:20:54.05+00:00' for the
       '...T18:20:54.050Z' that went out) - the same instant, different text. Comparing the text
       called a SUCCESSFUL write "kept by the server", so the save retried for ever and the farmer
       saw "Not saved online" (seen live on the UK account, 16 Sep 2026). */
    if(typeof a === 'string' && typeof b === 'string'){
      var ISO = /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:?\d\d)$/;
      if(ISO.test(a) && ISO.test(b)){
        var ta = Date.parse(a), tb = Date.parse(b);
        if(!isNaN(ta) && !isNaN(tb)) return ta === tb;
      }
    }
    if(typeof a === 'number' || typeof b === 'number'){ var na = Number(a), nb = Number(b); if(!isNaN(na) && !isNaN(nb)) return na === nb; }
    return String(a) === String(b);
  }
  function _jcopy(v){ return (v && typeof v === 'object') ? JSON.parse(JSON.stringify(v)) : v; }
  /* -539 (the UK's -487): one setting that two devices changed. base = what this device last had from the server, mine = here now,
     fresh = the server now. Whatever changed here goes on top of the server's copy, piece by piece, and what was removed here stays
     removed. A list, and an answer that carries its own time (at), is one piece: an approved budget is never half of each. */
  function _merge3(base, mine, fresh){
    if(_profSameValue(mine, base)) return fresh;
    var o = function(v){ return !!v && typeof v === 'object' && !Array.isArray(v); };
    if(!o(mine) || !o(fresh) || 'at' in mine || 'at' in fresh) return mine;
    var b = o(base) ? base : {}, out = {};
    Object.keys(fresh).forEach(function(k){ if(k in mine || !(k in b)) out[k] = fresh[k]; });
    Object.keys(mine).forEach(function(k){ if(!(k in fresh) && (k in b) && _profSameValue(mine[k], b[k])) return;   /* removed on the other device */
      out[k] = (k in fresh) ? _merge3(b[k], mine[k], fresh[k]) : mine[k]; });
    return out;
  }
  /* A list of separate entries (price alerts): each entry is its own piece. */
  function _mergeList(base, mine, fresh){
    if(!Array.isArray(mine) || !Array.isArray(fresh)) return mine;
    var has = function(l, x){ return Array.isArray(l) && l.some(function(y){ return _profSameValue(x, y); }); };
    var out = fresh.filter(function(x){ return has(mine, x) || !has(base, x); });
    mine.forEach(function(x){ if(!has(out, x) && !has(base, x)) out.push(x); }); return out;
  }
  function _profMerge(col, base, mine, fresh){
    if(fresh == null || !mine || typeof mine !== 'object') return mine;
    if(col === 'price_alerts') return _mergeList(base, mine, fresh);
    var m = _merge3(base, mine, fresh);
    if(col === 'onboarding' && m && m.ent && fresh.ent && String(fresh.ent.at||'') > String(m.ent.at||'')){ m = _jcopy(m); m.ent = _jcopy(fresh.ent); }   /* what the farm grows: the later answer */
    return m;
  }
  /* The settings that live outside ST, by column. */
  var _PROF_ELSE = { loan_app: ['ST_LOANAPP'], crop_prices: ['ST_CROP', 'prices'], crop_types: ['ST_CROP', 'cropTypes'], plan_hedge: ['ST_PLAN', 'hedge'] };
  function _profHere(st, col){ var e = _PROF_ELSE[col], k = _PROF_COL_TO_KEY[col]; if(e) return global[e[0]] && (e[1] ? global[e[0]][e[1]] : global[e[0]]); return k ? st[k] : undefined; }
  function _profLay(st, col, v){ var e = _PROF_ELSE[col], k = _PROF_COL_TO_KEY[col]; v = _jcopy(v);
    if(!e){ if(k) st[k] = v; return; } var o = global[e[0]]; if(!o || !v) return;
    if(e[1]) o[e[1]] = v; else { Object.keys(o).forEach(function(q){ if(!(q in v)) delete o[q]; }); Object.keys(v).forEach(function(q){ o[q] = v[q]; }); } }
  /* Another device saved first: what is about to be sent goes on top of the copy just read, and the screen shows the two together. */
  function _profOnTop(body, base, st){
    var ack = _profAckGet() || {};
    Object.keys(body).forEach(function(col){ var was = body[col]; if(!was || typeof was !== 'object' || !(col in ack)) return;
      var m = _jcopy(_profMerge(col, base[col], was, ack[col])); if(_profSameValue(m, was)) return;
      var here = _profHere(st, col); body[col] = m; if(here !== undefined) _profLay(st, col, _profMerge(col, was, here, m)); });
  }
  function _profNoteAck(row){
    if(!row || typeof row !== 'object') return;
    var ack = _profAckGet() || {};
    Object.keys(row).forEach(function(k){ ack[k] = _jcopy(row[k]); });   /* -539: a copy: the screen edits the object it was given, and that is not what the server has */
    _profAck = ack; _profAckFarm = farm.active();
    try{ var k = _profAckKey(); if(k) localStorage.setItem(k, JSON.stringify(ack)); }catch(e){}
  }
  /* db column -> the name the app keeps it under, for the fields the settings save writes.
     Used after the server keeps its own row: this device adopts the server's values for
     everything the farmer did NOT change here, so the next save cannot push them back. */
  var _PROF_COL_TO_KEY = {
    name: 'farmName', owner_name: 'ownerName', province: 'province', region: 'region',
    farm_ha: 'farmHa', farm_type: 'farmType', fy_start_month: 'fyStartMonth', lang: 'lang',
    vat_registered: 'vatRegistered', vat_category: 'vatCategory', vat_efiling_pay: 'vatEfilingPay', vat_parta: 'vatPartA', owner_dob: 'ownerDob', owner_med_aid: 'ownerMedAid', tax_number: 'taxNumber',
    utr: 'taxNumber', vat_number: 'vatNumber', entity_type: 'entityType', partners: 'partners',
    farm_address: 'farmAddr', paye_ref: 'payeRef', stock_mark: 'stockMark',
    stock_mark_type: 'stockMarkType', herd_mark: 'stockMark',
    bank_balance: 'bankBalance', bank_balance_at: 'bankBalanceAt',
    season_start_month: 'seasonStartMonth', budget_expense_target: 'budgetExpenseTarget',
    uif_ref: 'uifRef', price_alerts: 'priceAlerts', bmb_flags: 'bmbFlags',   /* -495 */
    onboarding: 'ob5',   /* -514 */
    stock_counts: 'stockCounts'   /* -539 */
  };
  function _profAdopt(st, mine, base){
    var ack = _profAckGet();
    if(!st || !ack) return;
    /* -539: and the settings that live outside ST, when nobody has touched them here since the last load: left as they were, the
       next save took them for an edit and sent this device's older copy back. */
    if(base) Object.keys(_PROF_ELSE).forEach(function(col){ if((mine && (col in mine)) || !(col in ack) || !(col in base) || _profSameValue(ack[col], base[col])) return;
      if(_profSameValue(_profHere(st, col), base[col])) _profLay(st, col, ack[col]); });
    Object.keys(ack).forEach(function(col){
      if(mine && (col in mine)) return;                 // the farmer changed this here: keep it
      var key = _PROF_COL_TO_KEY[col];
      if(!key) return;                                  // rain, crop prices and the like live elsewhere
      var v = ack[col];
      if(v === undefined) return;
      if(col === 'partners' || col === 'price_alerts' || col === 'bmb_flags' || col === 'onboarding' || col === 'stock_counts'){ try{ v = (typeof v === 'string') ? JSON.parse(v) : v; }catch(e){ return; } }
      if(col === 'stock_counts' && v == null) return;
      st[key] = _jcopy(v);
    });
    /* Settings may be on screen with the OLD value still in its inputs - and Save settings reads the
       inputs, so it would write the old value straight back (seen live, 16 Sep 2026). Tell the app. */
    try{ if(typeof global.aiProfileAdopted === 'function') global.aiProfileAdopted(); }catch(e){}
  }
  function _profChanged(payload){
    var out = {};
    Object.keys(payload).forEach(function(k){
      var ack = _profAckGet();
      if(!ack || !(k in ack) || !_profSameValue(ack[k], payload[k])) out[k] = payload[k];
    });
    return out;
  }
  /* One statement: send the changed fields, read back what the server kept. */
  /* -539: the other saves to the farm's row (budget, tax plan, home figures). Their answer carried the row's new version, and noting it
     told the next settings save that this device had seen the whole row: it then went over another device's change unread. The version
     is noted only when the row was still the one this device knew, or when it knew none yet. */
  async function _farmPart(fid, vals){
    var cols = Object.keys(vals).concat(['updated_at']).join(','), ack = _profAckGet(), r;
    if(ack && ack.updated_at){
      r = await client().from('farms').update(vals).eq('id', fid).eq('updated_at', ack.updated_at).select(cols);
      if(r.error) return r;
      if((r.data || []).length){ try{ _profNoteAck(r.data[0]); }catch(e){} return r; }
    }
    r = await client().from('farms').update(vals).eq('id', fid).select(cols);
    try{ if(!r.error && (r.data || []).length){ var row = Object.assign({}, r.data[0]); if(ack && ack.updated_at) delete row.updated_at; _profNoteAck(row); } }catch(e){}
    return r;
  }
  async function _profWrite(fid, payload){
    var keys = Object.keys(payload);
    if(!keys.length) return { skipped: true };
    var q = client().from('farms').update(payload).eq('id', fid);
    /* The write only applies while the row is still the version this device last read: a row
       that has moved on matches nothing, so 0 rows come back and the caller knows it was kept.
       This does not depend on a database trigger - SA's farms table already carries an older
       trigger that stamps updated_at BEFORE any guard would run, so a guard could never see the
       version the client sent (probed live, 16 Sep 2026). Proved on the live row: a stale
       version updates 0 rows, the current version updates 1 and stamps a new one. */
    var ack = _profAckGet();
    if(ack && ack.updated_at) q = q.eq('updated_at', ack.updated_at);
    var r = await q.select(keys.concat(['updated_at']).join(','));
    if(r.error) return { error: r.error };
    var rows = r.data || [];
    if(!rows.length) return { stale: true };
    var row = rows[0];
    var kept = keys.every(function(k){ return _profSameValue(row[k], payload[k]); });
    if(kept){ _profNoteAck(row); return { ok: true, row: row }; }
    return { stale: true, row: row };
  }
  function profileFromDb(r){ if(!r) return null; var p={};
    _profNoteAck(r);   /* what the server has, field by field */
    /* Underscore-prefixed, so the hydrate's blanket copy onto ST skips it and
       the rain book applies it to ST_RAIN itself. */
    if(r.rain_lat!=null || r.rain_mode!=null || r.rain_year_start!=null){
      p._rain={};
      if(r.rain_lat!=null && r.rain_lon!=null) p._rain.loc={ lat:Number(r.rain_lat), lon:Number(r.rain_lon), town:r.rain_town||'' };
      if(r.rain_mode!=null) p._rain.mode=r.rain_mode;
      if(r.rain_year_start!=null) p._rain.yearStart=parseInt(r.rain_year_start,10);
      if(r.rain_normal_override!=null) p._rain.normalOverride=Number(r.rain_normal_override);
    }
    if(r.rain_not_kept!=null){ p._rain=p._rain||{}; p._rain.notKept=Array.isArray(r.rain_not_kept)?r.rain_not_kept:[]; }
    if(r.rain_plant_mm!=null || r.rain_plant_days!=null){ p._rain=p._rain||{}; p._rain.rule={ plantMm:(r.rain_plant_mm!=null?Number(r.rain_plant_mm):null), plantDays:(r.rain_plant_days!=null?parseInt(r.rain_plant_days,10):null) }; }
    /* What some device already derived: frost, the season lean, the veld norm.
       Read back so a second computer, and the phone, show the same figures
       without re-fetching an archive. Null branches mean "not derived". */
    if(r.rain_derived!=null){ p._rain=p._rain||{}; p._rain.derived=r.rain_derived; }
    /* Year-end stock counts, keyed by tax year (stock_counts_migration.sql). An absent
       year means "not counted", never zero - see the column comment. */
    if(r.stock_counts!=null){
      try{ p.stockCounts = (typeof r.stock_counts==='string') ? JSON.parse(r.stock_counts) : r.stock_counts; }
      catch(e){ p.stockCounts = {}; }
    }
    if(r.rain_fill_sat!=null){ p._rain=p._rain||{}; p._rain.fillFromSat=!!r.rain_fill_sat; }
    if(r.name!=null) p.farmName=r.name;
    if(r.owner_name!=null) p.ownerName=r.owner_name;
    if(r.province!=null) p.province=r.province;
    if(r.farm_ha!=null) p.farmHa=Number(r.farm_ha);
    if(r.farm_type!=null) p.farmType=r.farm_type;
    if(r.fy_start_month!=null) p.fyStartMonth=parseInt(r.fy_start_month,10);
    if(r.lang!=null) p.lang=r.lang;
    if(r.vat_registered!=null) p.vatRegistered=!!r.vat_registered; else if('vat_registered' in r) p._vatNone=true;   /* -539: never answered - said so, not guessed */
    /* The category decides the VAT201 due date. It lived only on this device until
       vat_category_migration.sql, so a phone quietly assumed A. */
    if(r.vat_category!=null)   p.vatCategory=String(r.vat_category);
    /* -477 D6: files AND pays the VAT201 on eFiling - the only case SARS gives the last business day. */
    if(r.vat_efiling_pay!=null) p.vatEfilingPay=!!r.vat_efiling_pay;
    if('vat_parta' in r) p.vatPartA=(r.vat_parta===null?null:!!r.vat_parta);
    if('owner_dob' in r) p.ownerDob=r.owner_dob||null;   /* -525 SA-008 */
    if('owner_med_aid' in r) p.ownerMedAid=(r.owner_med_aid==null?0:(+r.owner_med_aid||0));   /* -524 SA-002: null = not answered */
    if(r.tax_number!=null) p.taxNumber=r.tax_number;
    if(r.vat_number!=null) p.vatNumber=r.vat_number;
    if(r.entity_type!=null) p.entityType=r.entity_type;
    if(r.partners!=null){ try{ p.partners=(typeof r.partners==='string')?JSON.parse(r.partners):r.partners; }catch(e){ p.partners=[]; } }
    if(r.bmb_flags!=null){ var _bf=_bmbJ(r.bmb_flags); if(_bf) p.bmbFlags=_bf; }   /* -495: Build my budget's answers and flags, every device */
    if(r.onboarding!=null){ try{ var _ob=(typeof r.onboarding==='string')?JSON.parse(r.onboarding):r.onboarding; if(_ob && typeof _ob==='object') p.ob5=_ob; }catch(e){} }   /* -514 (no version stamp = a farm from before -514 that picked Close corporation in Settings: never the checklist) */
    if(r.farm_address!=null) p.farmAddr=r.farm_address;
    if(r.paye_ref!=null) p.payeRef=r.paye_ref;
    if(r.stock_mark!=null) p.stockMark=r.stock_mark;
    if(r.stock_mark_type!=null) p.stockMarkType=r.stock_mark_type;
    /* Device-sync settings. The scalars land on ST through the caller's generic
       key-copy; the blobs are handed back under their own names because they belong to
       ST_CROP, ST_PLAN and ST_LOANAPP rather than ST, and the caller applies those. */
    if(r.bank_balance!=null)          p.bankBalance=Number(r.bank_balance);
    if(r.bank_balance_at!=null)       p.bankBalanceAt=r.bank_balance_at;
    /* What the server holds right now, so profileSave can tell whether the farmer
       actually changed the balance or merely re-saved the profile around it. */
    _bankSeen = (r.bank_balance!=null) ? Number(r.bank_balance) : null;
    if(r.season_start_month!=null)    p.seasonStartMonth=parseInt(r.season_start_month,10);
    if(r.budget_expense_target!=null) p.budgetExpenseTarget=Number(r.budget_expense_target);
    if(r.loan_app!=null)              p._loanApp=r.loan_app;
    if(r.crop_prices!=null)           p._cropPrices=r.crop_prices;
    if(r.crop_types!=null)            p._cropTypes=r.crop_types;
    if(r.plan_hedge!=null)            p._planHedge=r.plan_hedge;
    /* -485 (5a F12): the employer's UIF reference, printed on payslips. */
    if(r.uif_ref!=null)               p.uifRef=r.uif_ref;
    /* -485 (B4-17): Market price alerts. The first load after the column exists also keeps the
       alerts this device held on its own (set before they synced), once; the app then sends the
       joined list with its next settings save. */
    if(r.price_alerts!==undefined && CAN_FARM_ALERTS){
      var _pa = r.price_alerts;
      try{ if(typeof _pa === 'string') _pa = JSON.parse(_pa); }catch(e){ _pa = null; }
      var _srvA = Array.isArray(_pa) ? _pa.slice() : [];
      if(_migOnce('alerts')){
        var _locA = (global.ST && Array.isArray(global.ST.priceAlerts)) ? global.ST.priceAlerts : [];
        var _ak = function(a){ return [a && a.commodity, a && a.direction, Number(a && a.price)].join('|'); };
        var _n0 = _srvA.length;
        _locA.forEach(function(a){ if(a && !_srvA.some(function(b){ return _ak(b) === _ak(a); })) _srvA.push(a); });
        if(_srvA.length > _n0) _migNote('alerts', _srvA.length - _n0);
      }
      p.priceAlerts = _srvA;
    }
    /* -485 (5a note): the accepted notice version, read back so a second device (or a cleared
       cache) is not asked to accept again what the farm already accepted. The marketing opt-in
       rides with it once its columns exist; until then this device's own answer is kept. */
    if(r.consent_version){
      var _lc = (global.ST && global.ST.consent) || null;
      p.consent = { policyVersion:String(r.consent_version), acceptedAt:r.consent_accepted_at||null,
                    marketing: (r.marketing_optin!==undefined) ? !!r.marketing_optin : !!(_lc && _lc.marketing),
                    marketingAt: (r.marketing_optin!==undefined) ? (r.marketing_optin ? (r.marketing_optin_at||null) : null) : ((_lc && _lc.marketingAt) || null) };
      /* A "yes" given before the columns existed lived only on this device; the new column starts
         at false with no date. Kept once (the settings save then sends it), never over a dated answer. */
      if(r.marketing_optin===false && !r.marketing_optin_at && _lc && _lc.marketing && CAN_FARM_MKT && _migOnce('marketing')){
        p.consent.marketing = true; p.consent.marketingAt = _lc.marketingAt || null; _migNote('marketing', 1);
      }
    }
    return p; }
  load.profile = async function(farmId){
    farmId=farmId||farm.active();
    const r=await client().from('farms').select((CAN_FARM_SETTINGS?'bank_balance,season_start_month,budget_expense_target,loan_app,crop_prices,crop_types,plan_hedge,':'')+(CAN_FARM_RAIN?'rain_lat,rain_lon,rain_town,rain_year_start,rain_mode,rain_normal_override,':'')+(CAN_FARM_RAIN_NK?'rain_not_kept,':'')+(CAN_FARM_RAIN_RULE?'rain_plant_mm,rain_plant_days,rain_fill_sat,':'')+(CAN_FARM_RAIN_DRV?'rain_derived,':'')+(CAN_FARM_STOCK?'stock_counts,':'')+(CAN_FARM_BANK_AT?'bank_balance_at,':'')+(CAN_FARM_VAT_CAT?'vat_category,':'')+(CAN_FARM_VAT_EFP?'vat_efiling_pay,':'')+(CAN_FARM_VAT_PARTA?'vat_parta,':'')+(CAN_FARM_OWNER_TAX?'owner_dob,owner_med_aid,':'')+(CAN_FARM_PARTNERS?'partners,':'')+(CAN_FARM_CONSENT?'consent_version,consent_accepted_at,':'')+(CAN_FARM_MKT?'marketing_optin,marketing_optin_at,':'')+(CAN_FARM_UIFREF?'uif_ref,':'')+(CAN_FARM_ALERTS?'price_alerts,':'')+(CAN_FARM_BMB?'bmb_flags,':'')+(CAN_FARM_ONB?'onboarding,':'')+'name,owner_name,province,farm_ha,farm_type,fy_start_month,lang,vat_registered,tax_number,vat_number,entity_type,stock_mark,stock_mark_type,farm_address,paye_ref,updated_at').eq('id',farmId).single();
    if(r.error) throw r.error;
    return profileFromDb(r.data);
  };
  var _profSnap=null;
  const profile = {
    // Update only the fields actually provided — never null out an existing value.
    // Core columns (always present) save first and independently of the
    // registration columns (vat_registered/tax_number/vat_number, added by
    // settings_profile_schema.sql) so a missing migration can never block the
    // whole save — the symptom that would otherwise be "nothing saved".
    async save(st){
      if(!st) return; const fid=farm.active(); if(!fid) return;
      var core={}, extra={};
      if(st.farmName) core.name=st.farmName;
      if(st.ownerName) core.owner_name=st.ownerName;
      if(st.province) core.province=st.province;
      if(st.farmHa!=null && st.farmHa!=='' && Number(st.farmHa)>0) core.farm_ha=Number(st.farmHa);   /* -514 R9: a blank farm size stays blank - never 0 over a farm that has none */
      if(st.farmType) core.farm_type=st.farmType;
      if(st.fyStartMonth!=null) core.fy_start_month=parseInt(st.fyStartMonth,10);
      if(st.lang) core.lang=st.lang;
      if(st.vatRegistered!=null) extra.vat_registered=!!st.vatRegistered;
      if(CAN_FARM_VAT_CAT && st.vatCategory) extra.vat_category=String(st.vatCategory);
      if(CAN_FARM_VAT_EFP && st.vatEfilingPay!=null) extra.vat_efiling_pay=!!st.vatEfilingPay;
      if(CAN_FARM_OWNER_TAX){ if('ownerDob' in st) extra.owner_dob=st.ownerDob||null; if('ownerMedAid' in st) extra.owner_med_aid=(+st.ownerMedAid||0); }   /* -525 SA-008 */
      if(CAN_FARM_VAT_PARTA && ('vatPartA' in st)) extra.vat_parta=(st.vatPartA===true||st.vatPartA===false)?st.vatPartA:null;   /* -524 */
      if(st.taxNumber) extra.tax_number=st.taxNumber;
      if(st.vatNumber) extra.vat_number=st.vatNumber;
      if(st.entityType) extra.entity_type=st.entityType;
      /* Gated on the column: an unknown column would sink the whole `extra` statement. */
      if(CAN_FARM_PARTNERS && Array.isArray(st.partners)) extra.partners=st.partners;
      if(st.farmAddr!=null) extra.farm_address=st.farmAddr;
      if(st.payeRef!=null) extra.paye_ref=st.payeRef;
      if(st.stockMark!=null) extra.stock_mark=st.stockMark;
      if(st.stockMarkType!=null) extra.stock_mark_type=st.stockMarkType;
      /* POPIA consent. Captured by the onboarding gate as {policyVersion, acceptedAt}
         but, until now, only ever stored in the browser \u2014 a cleared cache erased the
         proof that consent was ever given. Written in its OWN statement and gated on
         the column probe, on the same rule as `extra`: a database that has not had the
         consent migration must not lose the farm name along with it. */
      var cons={};
      if(CAN_FARM_CONSENT && st.consent && st.consent.policyVersion){
        cons.consent_version    = st.consent.policyVersion;
        cons.consent_accepted_at= st.consent.acceptedAt || new Date().toISOString();
      }
      /* -485 (5a C11): the news-and-offers opt-in is its own answer (POPIA s69), kept with the
         consent record. Sent only from a device that holds a consent record, so a device that
         never asked cannot switch another device's "yes" off. */
      if(CAN_FARM_MKT && st.consent && st.consent.policyVersion){
        cons.marketing_optin    = !!st.consent.marketing;
        cons.marketing_optin_at = st.consent.marketing ? (st.consent.marketingAt || null) : null;
      }
      /* -485: the employer's UIF reference and the Market price alerts. Own statement, own gate,
         on the same rule as every other optional column. */
      var fu={};
      if(CAN_FARM_UIFREF && st.uifRef!=null) fu.uif_ref = String(st.uifRef).trim() || null;
      if(CAN_FARM_ALERTS && Array.isArray(st.priceAlerts)) fu.price_alerts = st.priceAlerts;
      /* The seven that used to live only in localStorage. Read from their own globals
         rather than from st, because only the three scalars are on ST — crop prices,
         crop types, forward selling and the lender-pack inputs belong to ST_CROP,
         ST_PLAN and ST_LOANAPP. Own statement, own gate: a database without the
         migration must not lose the farm name along with them. */
      var sett={};
      if(CAN_FARM_SETTINGS){
        if(st.bankBalance!=null && st.bankBalance!==''){
          sett.bank_balance=Number(st.bankBalance);
          /* Date it only when the FIGURE moved. Stamping on every profile save would
             make a month-old balance look like this morning's the next time someone
             edited a VAT number, which is the exact dishonesty this column exists to
             remove. */
          /* The date ON THE STATEMENT when the farmer gave one (Money Flow asks for it, so
             the books can be checked against the bank); otherwise the day it changed. */
          if(CAN_FARM_BANK_AT && st.bankBalanceAt){
            sett.bank_balance_at=String(st.bankBalanceAt).slice(0,10);
            _bankSeen=Number(st.bankBalance);
          } else if(CAN_FARM_BANK_AT && Number(st.bankBalance)!==_bankSeen){
            sett.bank_balance_at=new Date().toISOString().slice(0,10);
            _bankSeen=Number(st.bankBalance);
          }
        }
        if(st.seasonStartMonth!=null)                                   sett.season_start_month=parseInt(st.seasonStartMonth,10);
        if(st.budgetExpenseTarget!=null && st.budgetExpenseTarget!=='') sett.budget_expense_target=Number(st.budgetExpenseTarget);
        try{ var _la=global.ST_LOANAPP; if(_la && Object.keys(_la).length) sett.loan_app=_la; }catch(e){}
        try{ var _cp=global.ST_CROP && global.ST_CROP.prices;    if(_cp && Object.keys(_cp).length) sett.crop_prices=_cp; }catch(e){}
        try{ var _ct=global.ST_CROP && global.ST_CROP.cropTypes; if(_ct && _ct.length)              sett.crop_types=_ct; }catch(e){}
        try{ var _ph=global.ST_PLAN && global.ST_PLAN.hedge;     if(_ph && Object.keys(_ph).length) sett.plan_hedge=_ph; }catch(e){}
      }
      var rainc={};
      if(CAN_FARM_RAIN){
        try{
          var _r=global.ST_RAIN;
          if(_r){
            if(_r.loc && _r.loc.lat!=null){ rainc.rain_lat=Number(_r.loc.lat); rainc.rain_lon=Number(_r.loc.lon); rainc.rain_town=_r.loc.town||null; }
            if(_r.mode) rainc.rain_mode=_r.mode;
            if(_r.yearStart!=null) rainc.rain_year_start=parseInt(_r.yearStart,10);
            if(_r.normal && _r.normal.override!=null) rainc.rain_normal_override=Number(_r.normal.override);
          }
        }catch(e){}
      }
      /* The stretches a farmer was not keeping the book, in their own update:
         until rainfall_not_kept.sql is run the column is missing, and a failed
         write must not take the farm's rain location down with it. Written only
         when this device actually holds the list, so a device that never loaded
         it cannot wipe another device's answer. */
      var raink={};
      if(CAN_FARM_RAIN_NK){
        try{ var _rk=global.ST_RAIN; if(_rk && Array.isArray(_rk.notKept)) raink.rain_not_kept=_rk.notKept; }catch(e){}
      }
      /* The planting rule and the satellite-fill switch, in their own update for
         the same reason. Written only once the farmer has chosen them — a device
         still on the defaults must never overwrite a choice made on another. */
      var rainr={};
      if(CAN_FARM_RAIN_RULE){
        try{
          var _rr=global.ST_RAIN;
          if(_rr && _rr.rule && _rr.rule.set){ rainr.rain_plant_mm=Number(_rr.rule.plantMm)||null; rainr.rain_plant_days=parseInt(_rr.rule.plantDays,10)||null; }
          if(_rr && _rr.fillSet) rainr.rain_fill_sat=!!_rr.fillFromSat;
        }catch(e){}
      }
      /* What this device DERIVED, so the phone and a second computer can show it
         without fetching an archive of their own. Frost and the season lean are
         written already GATED -- rnFrostCalibrated() decides frost, and
         rnSeasOutlook() returns null when the run is stale, biased, or a coin
         toss -- so a reader inherits the desktop's judgement rather than having
         to re-implement it.

         Written only when this device actually derived something. A computer
         that has never set up rainfall holds nothing, and must not null out the
         figures another device worked out. */
      var raind={};
      if(CAN_FARM_RAIN_DRV){
        try{
          var _rd=global.ST_RAIN, drv={ at:null, frost:null, season:null, veld:null };
          if(_rd){
            try{ if(typeof rnFrostCalibrated==='function' && rnFrostCalibrated() && _rd.frost) drv.frost=_rd.frost; }catch(e){}
            try{
              var _so=(typeof rnSeasOutlook==='function') ? rnSeasOutlook() : null;
              if(_so){
                drv.season={ months:_so.months, n:_so.n, below:_so.below, lean:_so.lean,
                             dryOf10:_so.dryOf10, wetOf10:_so.wetOf10,
                             /* the ensemble's OWN fetch date: staleness is judged
                                against this, never against `at`. */
                             fetched:(_rd.seas && _rd.seas.fetched) || null };
              }
            }catch(e){}
            try{
              var _vl=(typeof rnVeldLines==='function') ? rnVeldLines() : null;
              if(_vl && _vl.now>0) drv.veld={ haLsu:Math.round(_vl.now*10)/10, pct:_vl.pct,
                                              src:(_vl.norm && _vl.norm.src)||null };
            }catch(e){}
          }
          if(drv.frost || drv.season || drv.veld){
            drv.at=new Date().toISOString().slice(0,10);
            raind.rain_derived=drv;
          }
        }catch(e){}
      }
      /* Year-end stock counts (stock_counts_migration.sql). Its own statement on the
         same rule as every other optional column: a database without it still saves the
         rest. Sent whenever the app holds the object at all - including when it is EMPTY,
         because clearing the last count has to overwrite the server's copy. Dropping the
         key instead would send nothing, and the old figure would come back on the next
         load. */
      var stockc={};
      if(CAN_FARM_STOCK && st.stockCounts && typeof st.stockCounts==='object') stockc.stock_counts=st.stockCounts;
      /* -495: Build my budget's answers, dismissals and builds. Own statement, own gate (a missing column must not sink the rest). */
      var bmbc={};
      if(CAN_FARM_BMB && st.bmbFlags && typeof st.bmbFlags==='object') bmbc.bmb_flags=st.bmbFlags;
      /* -514: the onboarding record. Own statement, own gate; without the column it stays on this device (OWNER-SQL.sql). */
      var onbc={};
      if(CAN_FARM_ONB && st.ob5 && typeof st.ob5==='object') onbc.onboarding=st.ob5;
      var snap=JSON.stringify({c:core,e:extra,k:cons,s:sett,r:rainc,n:raink,p:rainr,d:raind,t:stockc,f:fu,b:bmbc,o:onbc}); if(snap===_profSnap) return;
      /* Only what differs from the row the server last confirmed. */
      var groups = [
        { all: core,  fatal: true },
        { all: extra, warn: 'Profile: optional fields (VAT/tax/business-type) not saved \u2014 run the profile-schema migrations in Supabase.' },
        { all: sett,  warn: 'Profile: device-sync settings not saved (migration missing?)' },
        { all: cons,  warn: 'Profile: POPIA consent not recorded \u2014 run the consent migration in Supabase.' },
        { all: rainr, warn: 'Profile: planting rule / satellite fill not saved \u2014 run rainfall_farm_settings.sql.' },
        { all: raind, warn: 'Profile: derived rain values (frost / season / veld) not saved \u2014 run rain_derived_migration.sql.' },
        { all: stockc, warn: 'Profile: year-end stock count not saved — run stock_counts_migration.sql.' },
        { all: fu,    warn: 'Profile: UIF reference / price alerts not saved — run pilot_followup_columns_sa.sql.' },
        { all: bmbc,  warn: 'Profile: Build my budget answers not saved — run sa-b10-bmb.sql.' },
        { all: onbc,  warn: 'Profile: onboarding checklist not saved — run OWNER-SQL.sql (-514).' },
        { all: raink, warn: 'Profile: rain-book gaps not saved \u2014 run rainfall_not_kept.sql.' },
        { all: rainc, warn: 'Profile: rainfall location not saved \u2014 run rainfall_schema.sql.' }
      ];
      var extraOk = true, firstErr = null, stale = [];
      for(var gi = 0; gi < groups.length; gi++){
        var g = groups[gi];
        g.body = _jcopy(_profChanged(g.all));   /* -539: a copy, so it is what was sent whatever is typed meanwhile */
        if(!Object.keys(g.body).length) continue;
        var res = await _profWrite(fid, g.body);
        if(res.error){
          if(g.fatal) throw res.error;
          extraOk = false; firstErr = firstErr || res.error;
          try{ console.warn(g.warn + ' (' + (res.error.message || res.error) + ')'); }catch(e){}
        } else if(res.stale){ stale.push(g); }
        else if(g.done) g.done();
      }
      if(stale.length){
        /* The server kept a newer row: re-read it, adopt everything the farmer did NOT change on
           this device (otherwise this device's older copy of those fields would be sent as if it
           were an edit), then send only what the farmer did change here. */
        var _ack0 = _jcopy(_profAckGet()) || {};   /* -539: what this device had from the server before it re-reads */
        try{ await load.profile(fid); }catch(e){}
        var mine = {}; stale.forEach(function(g){ Object.keys(g.body).forEach(function(k){ mine[k] = true; }); });
        try{ stale.forEach(function(g){ _profOnTop(g.body, _ack0, st); }); }catch(e){}   /* -539 */
        try{ _profAdopt(st, mine, _ack0); }catch(e){}
        for(var si = 0; si < stale.length; si++){
          var s2 = stale[si], done2 = false, r2 = null;
          /* Up to three rounds, not one. The guard is optimistic concurrency on
             farms.updated_at, and losing it once is ordinary: the row moves whenever
             anything else writes to it, and a page load writes to it. Giving up after a
             single retry turned "somebody else touched the row a moment ago" into a
             refused save - proved on a live account, where the farmer was told the figure
             had not reached the server while the only other writer was this same page
             finishing its own hydrate. Each round re-reads the row first, so it is always
             a fresh version that is sent, and the loop is bounded so a genuinely
             contested row still fails rather than spinning. */
          for(var at = 0; at < 3 && !done2; at++){
            /* Re-read the row so the next attempt carries a fresh version - but do NOT
               adopt into `st` again. The one adoption above is what stops this device
               sending its older copy of fields the farmer did not touch; repeating it on
               every round writes server values back over whatever the farmer has typed
               SINCE the save started, and _profAdopt also refills the Settings inputs
               from them. A retry that takes a second or two would quietly undo the very
               correction the farmer had just made - which is exactly what a farmer does
               after a refused save. The retry does not need it: body2 is computed from
               s2.body against the ack, and never reads `st`. */
            if(at > 0){ var _ackN = _jcopy(_profAckGet()) || {}; try{ await load.profile(fid); _profOnTop(s2.body, _ackN, st); }catch(e){} }
            var body2 = _profChanged(s2.body);
            if(!Object.keys(body2).length){ done2 = true; if(s2.done) s2.done(); break; }
            r2 = await _profWrite(fid, body2);
            if(r2.error){
              if(s2.fatal) throw r2.error;
              extraOk = false; firstErr = firstErr || r2.error;
              done2 = true;
            } else if(!r2.stale){
              done2 = true; if(s2.done) s2.done();
            }
          }
          if(!done2 && r2 && r2.stale){
            extraOk = false;
            firstErr = firstErr || Object.assign(new Error('These settings were changed on another device'), { code: 'stale' });
          }
        }
      }
      if(extraOk) _profSnap=snap;
      /* A refused statement is a failed save: the queue reports it and nothing is marked saved. */
      else if(firstErr) throw firstErr;
      return true;
    }
  };


  // ---- FILE STORAGE (private 'Attachments' bucket) -------------------------
  // Files are namespaced {farm_id}/{module}/{sub}/{uuid}_{name}. The leading
  // farm_id is what the Storage RLS policy checks via is_farm_member(), so file
  // access inherits the same tenant isolation as every table.
  const STORAGE_BUCKET = 'Attachments';
  function _dataUrlToBlob(dataUrl){
    var parts = String(dataUrl).split(',');
    var meta = parts[0] || '', b64 = parts[1] || '';
    var mime = (meta.match(/data:([^;]+)/) || [])[1] || 'application/octet-stream';
    var bin = atob(b64), len = bin.length, arr = new Uint8Array(len);
    for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }
  function _blobToDataUrl(blob){
    return new Promise(function (resolve, reject) {
      try { var fr = new FileReader(); fr.onload = function () { resolve(fr.result); }; fr.onerror = function () { reject(fr.error || new Error('read failed')); }; fr.readAsDataURL(blob); }
      catch (e) { reject(e); }
    });
  }
  const storage = {
    bucket: STORAGE_BUCKET,
    path: function (farmId, module, sub, filename) {
      var safe = String(filename || 'file').replace(/[^A-Za-z0-9._-]/g, '_');
      if (safe.length > 80) safe = safe.slice(safe.length - 80);
      var uid = null;
      try { uid = (global.crypto && global.crypto.randomUUID) ? global.crypto.randomUUID() : null; } catch (e) { uid = null; }
      if (!uid) uid = Date.now().toString(36) + Math.random().toString(16).slice(2, 10);
      var arr = [farmId, module];
      if (sub != null && sub !== '') arr.push(String(sub));
      return arr.join('/') + '/' + uid + '_' + safe;
    },
    async upload(path, fileOrDataUrl, contentType) {
      var body = fileOrDataUrl;
      if (typeof fileOrDataUrl === 'string' && fileOrDataUrl.indexOf('data:') === 0) {
        body = _dataUrlToBlob(fileOrDataUrl);
        if (!contentType) contentType = body.type;
      }
      var opts = { upsert: true };
      if (contentType) opts.contentType = contentType;
      const { data, error } = await client().storage.from(STORAGE_BUCKET).upload(path, body, opts);
      if (error) throw error;
      return (data && data.path) || path;
    },
    async signedUrl(path, expiresIn) {
      const { data, error } = await client().storage.from(STORAGE_BUCKET).createSignedUrl(path, expiresIn || 3600);
      if (error) throw error;
      return data.signedUrl;
    },
    async download(path) {
      // Fetch a stored file as a base64 data URL, for embedding into self-contained
      // exports (compliance packs) that must work offline / when printed.
      const { data, error } = await client().storage.from(STORAGE_BUCKET).download(path);
      if (error) throw error;
      return await _blobToDataUrl(data);
    },
    async remove(paths) {
      var list = Array.isArray(paths) ? paths : [paths];
      list = list.filter(Boolean);
      if (!list.length) return true;
      const { error } = await client().storage.from(STORAGE_BUCKET).remove(list);
      if (error) throw error;
      return true;
    }
  };

  // ---- EXPORT --------------------------------------------------------------
  /* ---- PAIRING A PHONE ------------------------------------------------------
     Settings shows a QR code and eight characters; the phone reads either one and
     hands it back, and an edge function (mobile Phase 1) exchanges it for a
     session. The farmer never types a password into a phone in a shed, and the
     phone never holds credentials of its own.

     Only a HASH of the secret is stored. A leaked row is then not enough to pair
     with - the secret exists on the desktop's screen and nowhere else. The code
     is what the farmer can read aloud when a scratched lens in the sun defeats
     the camera, which is the failure WhatsApp's own linked-devices flow plans for.
     ------------------------------------------------------------------------- */
  const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no I, O, 0 or 1 - this gets read aloud
  function _hex(bytes){
    var out=''; for(var i=0;i<bytes.length;i++) out += ('0'+bytes[i].toString(16)).slice(-2);
    return out;
  }
  const pairing = {
    available(){ return !!(global.crypto && global.crypto.subtle && global.crypto.getRandomValues); },
    async create(kind){
      const fid = farm.active();
      if(!fid) throw new Error('No active farm');
      if(!pairing.available()){
        throw new Error('This browser cannot make a secure code. Open the app over https and try again.');
      }
      const rnd = new Uint8Array(24); global.crypto.getRandomValues(rnd);
      let code = ''; for(let i=0;i<8;i++) code += PAIR_ALPHABET[rnd[i] % PAIR_ALPHABET.length];
      const secret = _hex(rnd.subarray(8));
      const digest = await global.crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
      const hash = _hex(new Uint8Array(digest));
      let uid = null;
      try{ const u = await auth.currentUser(); uid = u && u.id; }catch(e){}
      if(!uid) throw new Error('Sign in again before adding a phone.');
      const r = await client().from('device_pair_tokens')
        .insert({ farm_id: fid, created_by: uid, code: code, token_hash: hash })
        .select().single();
      if(r.error) throw r.error;
      /* "Whose phone is this?" The code row is deleted the moment a phone uses it, so the
         answer is kept on its own row, which the phone finds through the same code. */
      let device = null;
      if(CAN_DEVICES){
        const d = await client().from('farm_devices')
          .insert({ farm_id: fid, pair_code: code, kind: kind === 'owner' ? 'owner' : 'staff', created_by: uid })
          .select().single();
        if(d.error) throw d.error;
        device = d.data || null;
      }
      return { code: code, secret: secret, farmId: fid, device: device,
               expiresAt: (r.data && r.data.expires_at) || null,
               id: (r.data && r.data.id) || null };
    },
    /* Cancelling a code the farmer decided not to use. Spending it is what makes
       it dead, so it is marked used rather than deleted - the row is the only
       record that a pairing was ever offered. */
    /* Phones added, newest first — only those a phone actually paired with. */
    async devices(){
      const fid = farm.active(); if(!fid || !CAN_DEVICES) return null;
      const r = await client().from('farm_devices').select('id,kind,pair_code,created_at').eq('farm_id', fid).order('created_at', { ascending: false });
      if(r.error) throw r.error;
      return r.data || [];
    },
    async setKind(id, kind){
      if(!id || !CAN_DEVICES) return false;
      const r = await client().from('farm_devices').update({ kind: kind === 'owner' ? 'owner' : 'staff' }).eq('id', id);
      if(r.error) throw r.error;
      return true;
    },
    async forget(id){
      if(!id || !CAN_DEVICES) return false;
      const r = await client().from('farm_devices').delete().eq('id', id);
      if(r.error) throw r.error;
      return true;
    },
    canAsk(){ return CAN_DEVICES; },
    /* Which phones are still being reminded, and when each last heard from us
       (reminders_migration.sql). The daily job retires a token Expo reports as
       dead, so a phone that has stopped can be SHOWN as stopped here rather than
       the farmer wondering why their deadlines went quiet. Keyed by device_id,
       which is the same row this list is built from. */
    async reminders(){
      const fid = farm.active(); if(!fid || !CAN_REMINDERS) return null;
      const r = await client().from('push_devices')
        .select('device_id,last_ok_at,retired_at,enabled,platform,lang')
        .eq('farm_id', fid);
      if(r.error) throw r.error;
      const by = {};
      for(const row of (r.data || [])) if(row.device_id) by[String(row.device_id)] = row;
      return by;
    },
    canRemind(){ return CAN_REMINDERS; },
    /* Whether a code was used: the edge function DELETES a code once a phone redeems it,
       so a row that is still here means no phone paired with it. */
    async tokenState(id){
      if(!id) return null;
      const r = await client().from('device_pair_tokens').select('id,used_at,device_label').eq('id', id).limit(1);
      if(r.error) throw r.error;
      return (r.data && r.data[0]) || null;
    },
    async revoke(id){
      if(!id) return;
      const r = await client().from('device_pair_tokens')
        .update({ used_at: new Date().toISOString(), device_label: 'cancelled' }).eq('id', id);
      if(r.error) throw r.error;
      return true;
    }
  };

  // ---- SAVE QUEUES -----------------------------------------------------------
  /* One save at a time per area, in the order the farmer made the changes.

     Saves used to run side by side. Each built its payload, sent several writes and only
     then recorded a snapshot of what it sent, so two saves in flight could land in the
     wrong order: the older one arrived last, the snapshot held the newer one, and every
     later save matched the snapshot and sent nothing. Seen live on 15 Sep 2026 (a business
     type switched back to sole stayed "partnership" on the server) and reproduced with
     delayed, reordered replies, together with a deleted loan written back by a save that
     was already on its way: removes ran outside any order. (06-tools/save-lane-harness.html)

     So each area has a queue. A save starts when the one before it has finished and reads
     the live state then. Removes join their area's queue. A save that fails is never
     marked saved: a dropped connection retries by itself, a refusal waits for the next app
     open or "Try again now".

     What has not reached the server is remembered on this device, per farm, so the next
     open sends it before loading the server's copy, and hydrate never loads over an area
     that still has something unsent. Until the first load of a session has finished,
     ordinary saves wait: a device pulls before it pushes. */
  var SYNC_KEY = 'ai_sync_unsent_';
  var SYNC_RETRY_MS = 20000;
  var _lanes = {}, _syncSubs = [], _syncIsOpen = false, _syncGateWaiters = [];
  var _syncLastOk = null, _syncCatching = false, _syncRaw = {}, _syncMods = {};
  function _syncNoop(){}
  function _syncEmit(){ _syncSubs.slice().forEach(function(f){ try{ f(); }catch(e){} }); }
  function _laneOf(area){
    return _lanes[area] || (_lanes[area] = { tail: Promise.resolve(), running: 0, waiting: 0, err: null, retryAt: 0, timer: null, lastSave: null, external: false });
  }
  function _unsentKey(){ var fid = farm.active(); return fid ? SYNC_KEY + fid : null; }
  function _unsentRead(){
    try{
      var k = _unsentKey(), o = k ? JSON.parse(localStorage.getItem(k) || 'null') : null;
      return { areas: (o && o.areas && typeof o.areas === 'object') ? o.areas : {}, ops: (o && Array.isArray(o.ops)) ? o.ops : [] };
    }catch(e){ return { areas: {}, ops: [] }; }
  }
  function _unsentWrite(u){
    try{
      var k = _unsentKey(); if(!k) return;
      if(!Object.keys(u.areas).length && !u.ops.length) localStorage.removeItem(k);
      else localStorage.setItem(k, JSON.stringify(u));
    }catch(e){}
  }
  /* A dropped connection is worth retrying on a timer; anything the database answered is
     not, until something changes. */
  function _syncKind(e){
    var code = (e && e.code != null) ? String(e.code) : '', msg = String((e && (e.message || e)) || '');
    if(global.navigator && global.navigator.onLine === false) return 'retry';
    if(/failed to fetch|networkerror|load failed|network request failed|timed? ?out|aborted/i.test(msg)) return 'retry';
    if(/^(57014|08\d\d\d|40001|40P01|53\d\d\d|PGRST00[0-3]|unavailable)$/.test(code)) return 'retry';
    if(e && (e.status === 0 || e.status === 429 || e.status >= 500)) return 'retry';
    return 'refused';
  }
  /* The column a refusal was about, so the farmer reads "Business type", not "Settings". */
  function _syncColumn(e){
    var msg = String((e && (e.message || e)) || ''), m;
    if((m = msg.match(/check constraint "[a-z0-9]+_([a-z0-9_]+)_chk"/))) return m[1];
    if((m = msg.match(/'([a-z0-9_]+)' column/))) return m[1];
    if((m = msg.match(/column [a-z0-9_]+\.([a-z0-9_]+) does not exist/))) return m[1];
    if((m = msg.match(/column "([a-z0-9_]+)"/))) return m[1];
    return null;
  }
  function _syncGate(){ return _syncIsOpen ? Promise.resolve() : new Promise(function(r){ _syncGateWaiters.push(r); }); }
  function _syncClear(L){ if(L.timer) clearTimeout(L.timer); L.timer = null; L.retryAt = 0; L.err = null; }
  function _queue(area, run, o){
    o = o || {};
    var L = _laneOf(area), hasFarm = !!farm.active();
    var gated = o.gate !== false && !_syncIsOpen && hasFarm;
    var opId = o.opId || null;
    if(hasFarm){
      var u = _unsentRead();
      if(o.op && !opId){
        opId = 'op' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        u.ops.push({ id: opId, area: area, mod: o.op.mod, method: o.op.method, args: o.op.args, tries: 0 });
        _unsentWrite(u);
      } else if(!o.op){ u.areas[area] = Date.now(); _unsentWrite(u); }   /* -529 SA-D2: the mark carries the time of this device's last unsent change */
    }
    if(!o.op) L.lastSave = run;
    if(gated) L.waiting++; else L.running++;
    _syncEmit();
    var job = (gated ? _syncGate() : Promise.resolve()).then(function(){
      if(gated){ L.waiting--; L.running++; }
      var r = L.tail.then(function(){ return run(); });
      L.tail = r.then(_syncNoop, _syncNoop);
      return r;
    });
    return job.then(function(v){
      L.running--;
      if(v === false) _syncFailed(area, L, { message: 'not saved' }, opId, 'refused');
      else _syncDone(area, L, opId);
      return v;
    }, function(e){
      L.running--;
      _syncFailed(area, L, e, opId);
      throw e;
    });
  }
  function _syncDone(area, L, opId){
    _syncLastOk = Date.now();
    if(farm.active()){
      var u = _unsentRead();
      if(opId) u.ops = u.ops.filter(function(x){ return x.id !== opId; });
      else if(L.running === 0 && L.waiting === 0 && !L.soon) delete u.areas[area];   /* -489 F10: nor while a debounced save is still to start */
      _unsentWrite(u);
      var opsLeft = u.ops.some(function(x){ return x.area === area; });
      if(L.err && !L.external && (opId ? (L.err.op === 'remove' && !opsLeft) : L.err.op === 'save')) _syncClear(L);
    }
    _syncEmit();
  }
  function _syncFailed(area, L, e, opId, kind){
    kind = kind || _syncKind(e);
    _syncClear(L);
    L.err = { kind: kind, code: (e && e.code) || null, column: _syncColumn(e), op: opId ? 'remove' : 'save' };
    if(kind === 'retry'){ L.retryAt = Date.now() + SYNC_RETRY_MS; L.timer = setTimeout(function(){ _syncRetry(area); }, SYNC_RETRY_MS); }
    try{ console.warn('Not saved online (' + area + ', ' + kind + '):', (e && (e.message || e)) || e); }catch(_){}
    _syncEmit();
  }
  function _syncRawCall(key, mod, args){ var fn = _syncRaw[key]; return fn ? fn.apply(mod, args) : true; }
  /* How to send an area from the live state - used by the next open and by retries, so a
     retry never replays an old argument (the filing rules are passed as a fresh list). */
  function _syncBoth(a, b){ return Promise.resolve(a()).then(function(x){ return Promise.resolve(b()).then(function(y){ return (x === false || y === false) ? false : true; }); }); }
  var _CATCHUP = {
    settings:  function(){ return global.ST ? _syncRawCall('profile.save', profile, [global.ST]) : true; },
    loans:     function(){ return global.ST_LOANS ? _syncRawCall('loans.saveAll', loans, [global.ST_LOANS]) : true; },
    livestock: function(){ return global.ST_LS ? _syncRawCall('livestock.saveAll', livestock, [global.ST_LS]) : true; },
    crops:     function(){ return global.ST_CROP ? _syncBoth(function(){ return _syncRawCall('crop.saveAll', crop, [global.ST_CROP]); }, function(){ return _syncRawCall('crop.saveConfig', crop, [global.ST_CROP]); }) : true; },
    orchard:   function(){ return global.ST_FRUIT ? _syncBoth(function(){ return _syncRawCall('orchard.saveAll', orchard, [global.ST_FRUIT]); }, function(){ return _syncRawCall('orchard.saveConfig', orchard, [global.ST_FRUIT]); }) : true; },
    plan:      function(){ return global.ST_PLAN ? _syncRawCall('plan.saveAll', plan, [global.ST_PLAN]) : true; },
    workers:   function(){ return global.ST_WORK ? _syncRawCall('workers.saveAll', workersSave, [global.ST_WORK]) : true; },
    fuel:      function(){ return (global.ST_FUEL && global.ST_FUEL.issues) ? _syncRawCall('fuel.saveAll', fuel, [global.ST_FUEL.issues]) : true; },
    rain:      function(){ return global.ST_RAIN ? _syncRawCall('rain.saveAll', rain, [global.ST_RAIN]) : true; },
    documents: function(){ return (global.ST && global.ST.docs) ? _syncRawCall('documents.saveAll', documents, [global.ST.docs]) : true; },
    budget:    function(){ return (global.ST && global.ST.budgets) ? _syncRawCall('budget.save', budget, [global.ST.budgets]) : true; },
    rules:     function(){ var list = (typeof global.catRules === 'function') ? global.catRules() : (global.ST && global.ST.catRules); return list ? _syncRawCall('rules.saveAll', rules, [list]) : true; }
  };
  /* -529 SA-D2 (UK-034): a mark left from an earlier session could overwrite newer server data on reconnect - another device
     (the phone, a second computer) changed the same area after this one stopped. Each mark now carries the time of this
     device's last unsent change; on catch-up an area whose server rows were changed after that (beyond a 2-minute allowance for
     clocks) is not sent: the server's copy is newer, so it stays, the mark goes, and the load that follows shows it. Marks from
     before this build carry no time and are sent as before. */
  var _AREA_TABLES = {
    livestock: ['herds','livestock_moves','animals','livestock_treatments','livestock_camps','livestock_breedings'],
    crops:     ['crop_lands','crop_events','crop_inputs','crop_compliance_settings','crop_compliance_logs'],
    orchard:   ['orchard_blocks','orchard_sprays','orchard_harvest','orchard_pricing','orchard_compliance_items'],
    plan:      ['plan_crops','plan_events'],
    workers:   ['workers','worker_settings','pay_runs','payslips','worker_ledger'],
    loans:     ['loans','overdrafts'],
    fuel:      ['fuel_issues'],
    rain:      ['rainfall_readings','rainfall_gauges'],
    documents: ['farm_documents'],
    rules:     ['category_rules'],
    settings:  ['@farms'], budget: ['@farms','budget_cells','budget_months']
  };
  async function _areaServerNewer(area, stamp){
    var tabs = _AREA_TABLES[area], fid = farm.active(); if(!tabs || !fid || !(typeof stamp === 'number')) return false;
    var newest = 0;
    for(var i = 0; i < tabs.length; i++){
      try{
        var t = tabs[i], q = (t === '@farms') ? client().from('farms').select('updated_at').eq('id', fid) : client().from(t).select('updated_at').eq('farm_id', fid);
        var r = await q.order('updated_at', { ascending: false }).limit(1);
        if(r && !r.error && r.data && r.data[0] && r.data[0].updated_at){ var ms = Date.parse(r.data[0].updated_at); if(ms > newest) newest = ms; }
      }catch(e){}
    }
    return newest > stamp + 120000;
  }
  /* Is this area's data actually on the device right now? */
  var _CATCHUP_HAS = {
    settings:  function(){ return !!global.ST; },
    loans:     function(){ return !!global.ST_LOANS; },
    livestock: function(){ return !!global.ST_LS; },
    crops:     function(){ return !!global.ST_CROP; },
    orchard:   function(){ return !!global.ST_FRUIT; },
    plan:      function(){ return !!global.ST_PLAN; },
    workers:   function(){ return !!global.ST_WORK; },
    fuel:      function(){ return !!(global.ST_FUEL && global.ST_FUEL.issues); },
    rain:      function(){ return !!global.ST_RAIN; },
    documents: function(){ return !!(global.ST && global.ST.docs); },
    budget:    function(){ return !!(global.ST && global.ST.budgets); },
    rules:     function(){ return !!(typeof global.catRules === 'function' || (global.ST && global.ST.catRules)); }
  };
  /* The app loads its own copy from this device (loadState) on the window 'load' event, while
     sign-in starts on DOMContentLoaded - so the catch-up below could run FIRST, with the state
     objects still empty. It then had nothing to send, cleared the unsent marks anyway, and the
     load that followed replaced the device's copy with the server's: a change left unsent when
     the app was closed was lost. Seen on the live account 16 Sep 2026 (an overdraft written to
     this device, marked unsent by hand, never reached the server and vanished on reload; the
     only requests at start-up were reads).

     So the app says when its own data is in place, and nothing is pushed or cleared before that. */
  var _localReady = false, _localWaiters = [];
  function _whenLocalReady(ms){
    if(_localReady) return Promise.resolve(true);
    return new Promise(function(res){
      var done = false;
      var t = setTimeout(function(){ if(!done){ done = true; res(false); } }, ms || 8000);
      _localWaiters.push(function(){ if(!done){ done = true; clearTimeout(t); res(true); } });
    });
  }
  function _replayOp(x){
    var fn = _syncRaw[x.mod + '.' + x.method], mod = _syncMods[x.mod];
    if(!fn || !mod) return Promise.resolve();
    return _queue(x.area, function(){ return fn.apply(mod, x.args || []); }, { gate: false, op: true, opId: x.id });
  }
  function _syncRetry(area){
    var L = _laneOf(area); if(L.external) return Promise.resolve();
    _syncClear(L);
    var u = _unsentRead(), jobs = [];
    u.ops.filter(function(x){ return x.area === area; }).forEach(function(x){ jobs.push(_replayOp(x).catch(_syncNoop)); });
    var run = _CATCHUP[area] || L.lastSave;
    if(u.areas[area] && run) jobs.push(_queue(area, run, { gate: false }).catch(_syncNoop));
    _syncEmit();
    return Promise.all(jobs);
  }
  function _syncWrap(area, modName, mod, method, isOp){
    var orig = mod && mod[method]; if(typeof orig !== 'function') return;
    _syncRaw[modName + '.' + method] = orig; _syncMods[modName] = mod;
    mod[method] = function(){
      var args = Array.prototype.slice.call(arguments);
      return _queue(area, function(){ return orig.apply(mod, args); }, isOp ? { op: { mod: modName, method: method, args: args } } : null);
    };
  }
  _syncWrap('settings',  'profile',   profile,     'save');
  _syncWrap('loans',     'loans',     loans,       'saveAll');
  _syncWrap('loans',     'loans',     loans,       'remove', true);
  _syncWrap('livestock', 'livestock', livestock,   'saveAll');
  _syncWrap('livestock', 'livestock', livestock,   'removeAnimal', true);
  _syncWrap('livestock', 'livestock', livestock,   'removeHerd', true);
  _syncWrap('livestock', 'livestock', livestock,   'removeCamp', true);
  _syncWrap('livestock', 'livestock', livestock,   'removeMove', true);   /* -538: offline, it was simply lost */
  _syncWrap('crops',     'crop',      crop,        'saveAll');
  _syncWrap('crops',     'crop',      crop,        'saveConfig');
  _syncWrap('crops',     'crop',      crop,        'removeLand', true);
  _syncWrap('orchard',   'orchard',   orchard,     'saveAll');
  _syncWrap('orchard',   'orchard',   orchard,     'saveConfig');
  _syncWrap('plan',      'plan',      plan,        'saveAll');
  _syncWrap('workers',   'workers',   workersSave, 'saveAll');
  _syncWrap('workers',   'workers',   workersSave, 'removeWorker', true);
  _syncWrap('workers',   'workers',   workersSave, 'removePayRun', true);
  _syncWrap('fuel',      'fuel',      fuel,        'saveAll');
  _syncWrap('fuel',      'fuel',      fuel,        'remove', true);
  _syncWrap('rain',      'rain',      rain,        'saveAll');
  _syncWrap('rain',      'rain',      rain,        'remove', true);
  _syncWrap('rain',      'rain',      rain,        'removeGauge', true);
  _syncWrap('documents', 'documents', documents,   'saveAll');
  _syncWrap('rules',     'rules',     rules,       'saveAll');
  /* -411: the six writers that saved outside the queues. A failure used to print one
     console line under a green status and the next load wiped the row. Assets, recurring
     bills, co-op settlements and import batches go in as operations - replayed with the
     arguments they were called with, and every one of them is now keyed so a replay can
     only ever leave one row. Budgets save the whole object, like the other saveAll lanes.
     Health records join the livestock lane, whose load is already guarded. */
  _syncWrap('budget',    'budget',    budget,      'save');
  /* -489 F10: a burst of budget edits is ONE save. The area is marked unsent at once (so an edit made just before the app
     closes is sent by the next open, and the next load keeps it - ai-auth.js), the save goes through the budget lane
     after BGT_SOON_MS of quiet, and a save already waiting in the lane for its turn takes the later edits with it (it
     reads the live budget when it starts) - saves stay in order, one after another, and never pile up. */
  var BGT_SOON_MS = 400, _BS = { t: null, pend: null, res: [] };
  function _bgtFire(){
    _BS.t = null; var L = _laneOf('budget'); L.soon = Math.max(0, (L.soon || 0) - 1);
    var waiters = _BS.res.splice(0), p = _BS.pend;
    if(!p){
      p = _queue('budget', function(){ _BS.pend = null; return _syncRawCall('budget.save', budget, [global.ST && global.ST.budgets]); });
      _BS.pend = p;
      p.then(function(){ if(_BS.pend === p) _BS.pend = null; }, function(){ if(_BS.pend === p) _BS.pend = null; });
    }
    waiters.forEach(function(w){ p.then(w[0], w[1]); });
  }
  budget.saveSoon = function(){
    if(!farm.active() || !(global.ST && global.ST.budgets)) return Promise.resolve(true);
    var L = _laneOf('budget');
    try{ var u = _unsentRead(); if(!u.areas.budget){ u.areas.budget = true; _unsentWrite(u); } }catch(e){}
    if(!_BS.t) L.soon = (L.soon || 0) + 1;
    clearTimeout(_BS.t);
    _syncEmit();
    return new Promise(function(res, rej){ _BS.res.push([res, rej]); _BS.t = setTimeout(_bgtFire, BGT_SOON_MS); });
  };
  budget.flushSoon = function(){ if(_BS.t){ clearTimeout(_BS.t); _bgtFire(); } };
  try{ global.addEventListener('pagehide', function(){ budget.flushSoon(); }); }catch(e){}
  _syncWrap('assets',    'asset',     asset,       'add',    true);
  _syncWrap('assets',    'asset',     asset,       'update', true);
  _syncWrap('assets',    'asset',     asset,       'remove', true);
  _syncWrap('recurring', 'recurring', recurring,   'add',    true);
  _syncWrap('recurring', 'recurring', recurring,   'update', true);
  _syncWrap('recurring', 'recurring', recurring,   'remove', true);
  _syncWrap('coop',      'coopSettlement', coopSettlement, 'addMany',       true);
  _syncWrap('coop',      'coopSettlement', coopSettlement, 'removeByBatch', true);
  _syncWrap('imports',   'importBatch', importBatch, 'create', true);
  _syncWrap('imports',   'importBatch', importBatch, 'remove', true);
  _syncWrap('livestock', 'livestock',  livestock,   'addHealth', true);

  /* ---- LIVE: another device's change reaches this screen without a reload ----------
     Supabase Realtime (live_updates_migration.sql puts these tables in the publication).
     Row-level security applies to what a browser hears, so it only ever hears its own farm.
     Deletes are NOT delivered here - Realtime cannot filter a delete by farm - so the
     caller keeps a slow poll for those. Only tables another device writes are listened to:
     the phone's events, and payslip "sent" answers. (signed off 19 Sep 2026) */
  const LIVE_TABLES = ['transactions', 'livestock_moves', 'livestock_treatments', 'livestock_health',
    'rainfall_readings', 'rainfall_gauges', 'fuel_issues', 'crop_inputs', 'orchard_sprays',
    'orchard_harvest', 'crop_events', 'farm_documents', 'payslip_sends'];
  let _liveCh = null, _liveFarm = null, _liveState = 'off';
  const live = {
    tables: LIVE_TABLES,
    state(){ return _liveState; },
    farm(){ return _liveFarm; },
    start(fid, onEvent, onState){
      live.stop();
      if(!fid) return;
      _liveFarm = fid; _liveState = 'joining';
      let ch = client().channel('farm-live-' + fid);
      LIVE_TABLES.forEach(function(t){
        ch = ch.on('postgres_changes', { event: '*', schema: 'public', table: t, filter: 'farm_id=eq.' + fid },
          function(p){ try{ if(onEvent) onEvent(t, p || {}); }catch(e){} });
      });
      _liveCh = ch.subscribe(function(status){ _liveState = String(status || ''); try{ if(onState) onState(_liveState); }catch(e){} });
    },
    stop(){
      if(_liveCh){ try{ client().removeChannel(_liveCh); }catch(e){} }
      _liveCh = null; _liveFarm = null; _liveState = 'off';
    }
  };

  const sync = {
    status(){
      var saving = false, failing = [];
      Object.keys(_lanes).forEach(function(a){
        var L = _lanes[a];
        if(L.running > 0) saving = true;
        if(L.err) failing.push({ area: a, kind: L.err.kind, column: L.err.column, retryAt: L.retryAt || 0 });
      });
      return { open: _syncIsOpen, saving: saving, catchingUp: _syncCatching, failing: failing, lastConfirmed: _syncLastOk };
    },
    onChange(fn){ if(typeof fn === 'function') _syncSubs.push(fn); },
    isOpen(){ return _syncIsOpen; },
    /* The first load of the session has finished: saves that were waiting go now. */
    open(){
      if(!_syncIsOpen){ _syncIsOpen = true; if(!_syncLastOk) _syncLastOk = Date.now(); _syncGateWaiters.splice(0).forEach(function(r){ r(); }); }
      _syncEmit();
    },
    /* Resolves when nothing is on its way (saves still waiting for the first load are not
       counted - they cannot start until that load, so waiting for them would never end). */
    idle(maxMs){
      return new Promise(function(res){
        var until = Date.now() + (maxMs || 15000);
        (function check(){
          var busy = Object.keys(_lanes).some(function(a){ return _lanes[a].running > 0; });
          if(!busy || Date.now() > until) res(); else setTimeout(check, 40);
        })();
      });
    },
    isUnsent(area){ var u = _unsentRead(); return !!u.areas[area] || u.ops.some(function(x){ return x.area === area; }); },
    /* -490: every area with something unsent (areas and remove ops), for the early reads and the update bar. */
    unsentAreas(){ var u = _unsentRead(), o = {}; Object.keys(u.areas || {}).forEach(function(a){ if(u.areas[a]) o[a] = true; }); (u.ops || []).forEach(function(x){ if(x && x.area) o[x.area] = true; }); return o; },
    /* Send what an earlier session never got to send. Runs before hydrate loads anything. */
    /* The app has loaded its own copy from this device: saves may go now. */
    localReady(){ _localReady = true; _localWaiters.splice(0).forEach(function(f){ try{ f(); }catch(e){} }); _syncEmit(); },
    isLocalReady(){ return _localReady; },
    whenLocalReady(ms){ return _whenLocalReady(ms); },
    settleDeleted(got){ return _settleDeleted(got); },   /* -538: hydrate asks this just before it lays a load over the screen */
    loadStart(){ _loadStart(); },                         /* -539: a new load of the farm begins: nothing half read is left over */
    settleLoad(got){ _settleLoad(got); },                 /* -539: which areas it had, once they are laid */
    /* -538: the rain book has been merged into this device's own */
    rainHeld(){ var R=global.ST_RAIN, fid=farm.active(); if(!R || !fid) return; _srvHeld('rainfall_gauges', (R.gauges||[]).map(function(g){ return rainGaugeToDb(g,fid); }));
      _srvHeld('rainfall_readings', (R.log||[]).filter(function(x){ return x && x.src!=='sat'; }).map(function(x){ return rainReadToDb(x,fid); })); },
    async catchUp(){
      if(!farm.active()) return;
      /* Never before this device's own data is in place: sending nothing and clearing the marks
         would drop the very changes this is here to protect. */
      if(!(await _whenLocalReady(8000))){
        try{ console.warn('Unsent changes are still waiting: the app had not loaded its own data yet.'); }catch(e){}
        return;
      }
      var u = _unsentRead();
      if(!u.ops.length && !Object.keys(u.areas).length) return;
      _syncCatching = true; _syncEmit();
      u.ops.forEach(function(x){ x.tries = (x.tries || 0) + 1; });
      u.ops = u.ops.filter(function(x){
        if(x.tries > 5){ try{ console.warn('Gave up on an unsent change after 5 app opens:', x.mod + '.' + x.method, x.args); }catch(_){} return false; }
        return true;
      });
      _unsentWrite(u);
      var jobs = u.ops.map(function(x){ return _replayOp(x).catch(_syncNoop); });
      Object.keys(u.areas).forEach(function(a){
        /* An area whose data is not on this device cannot be sent - and must not be marked as
           sent either, or the next load would write over it. */
        if(!(_CATCHUP[a] && _CATCHUP_HAS[a] && _CATCHUP_HAS[a]())) return;
        var stamp = u.areas[a];
        jobs.push(_areaServerNewer(a, stamp).then(function(newer){
          if(newer){   /* -529 SA-D2 */
            try{ console.warn('Not sending old unsent changes to ' + a + ': the server has newer ones (changed after ' + new Date(stamp).toISOString() + ').'); }catch(_){}
            var u2 = _unsentRead(); if(u2.areas[a] === stamp){ delete u2.areas[a]; _unsentWrite(u2); }
            return;
          }
          return _queue(a, function(){ return _catchPrime(a).then(_CATCHUP[a]); }, { gate: false });   /* -538 */
        }).catch(_syncNoop));
      });
      return Promise.all(jobs).then(function(){ _syncCatching = false; _syncEmit(); });
    },
    /* The device holds another account's or another farm's records: never send them. */
    discardUnsent(){ try{ var k = _unsentKey(); if(k) localStorage.removeItem(k); }catch(e){} try{ _profAckClear(); }catch(e){} },
    retryAll(){
      var jobs = [];
      Object.keys(_lanes).forEach(function(a){ if(_lanes[a].err && !_lanes[a].external) jobs.push(_syncRetry(a)); });
      return Promise.all(jobs);
    },
    /* Rows the server kept instead of the copy this device sent, newest last (-415). */
    kept(){ return _srvKept.slice(); },
    /* For writes the app sends itself (the transaction outbox, attachments). */
    report(area, e){
      var L = _laneOf(area); L.external = true;
      if(e) L.err = { kind: _syncKind(e), code: (e && e.code) || null, column: null, op: 'save' };
      else { L.err = null; _syncLastOk = Date.now(); }
      _syncEmit();
    }
  };
  try{ global.addEventListener('online', function(){ sync.retryAll(); }); }catch(e){}

  /* -463: the Tax home's figures, written down for the phone (farms.tax_plan). The phone shows
     them and never works tax out itself. One column, one small object; nothing reads it back
     here - this page always recomputes. */
  const taxPlan = {
    async save(plan){
      const fid=farm.active(); if(!fid || !CAN_TAX_PLAN || !plan) return false;
      const r=await _farmPart(fid, { tax_plan: plan });
      if(r.error){ console.warn('Tax plan not saved - add farms.tax_plan. (' + (r.error.message || r.error) + ')'); return false; }
      return true;
    }
  };

  /* -469: Home's profit, day by day, written down for the phone (farms.home_money). */
  const homeMoney = {
    async save(snap){
      const fid=farm.active(); if(!fid || !CAN_HOME_MONEY || !snap) return false;
      const r=await _farmPart(fid, { home_money: snap });
      if(r.error){ console.warn('Home figures not saved - add farms.home_money. (' + (r.error.message || r.error) + ')'); return false; }
      return true;
    }
  };

  global.AI = { markLoaded: markLoaded, writes: function(){ return _aiWrites.slice(); }, writesReset: function(){ _aiWrites.length=0; }, init: client, projectRef: PROJECT_REF, auth, farm, sync: sync, load, txn, account, budget, taxPlan, homeMoney, recurring, asset, loans,
                coopSettlement: coopSettlement, livestock: livestock, crop: crop, orchard: orchard, plan: plan, workers: workersSave, profile: profile,
                documents: documents, fuel: fuel, rain: rain,
                storage: storage,
                importBatch: importBatch,
                rules, looks: looks,
                pairing: pairing, live: live,
                _map: { catToId, catToCode, appToDb, dbToApp },
                /* Test hooks. 06-tools/schema-probe-harness.html drives the capability
                   probe directly - what it asserts (a dropped packet must not un-learn a
                   column) cannot be reached through a public method, because the whole
                   point is what happens on the SECOND load. Nothing in the app calls
                   these. */
                __probeCaps: probeCaps, __client: client,
                /* 06-tools/sa-doubling-harness.html: the copy collapse and the row key (-448). */
                __collapseRepeats: _collapseRepeats, __rowKey: _rowKey,
                /* -491: 06-tools/sa-grid-491-harness.html - the Spreadsheet's whitelists, probe flags and keyed prune */
                _grid: { fromDb: gridFromDb, toDb: gridToDb, goneIds: _srvGoneIds, changed: _gridChanged, note: _srvNote, capCols: CAP_COLS,
                         caps: function(){ return { CAN_BUDGET_CELLS: CAN_BUDGET_CELLS, CAN_BUDGET_SCEN: CAN_BUDGET_SCEN, CAN_BUDGET_YP: CAN_BUDGET_YP, CAN_BUDGET_FC: CAN_BUDGET_FC }; },
                         setCaps: function(on, yp, fc){ CAN_BUDGET_CELLS = !!on; CAN_BUDGET_SCEN = !!on; CAN_BUDGET_YP = (yp === undefined) ? !!on : !!yp; CAN_BUDGET_FC = (fc === undefined) ? !!on : !!fc; },
                         mem: function(t){ var x = _SRV[t]; return x ? Object.keys(x.rows).length : null; }, probeCol: _probeCol },
                /* -495: 06-tools/sa-bmb-495-harness.html - the five jsonb whitelists, their probes and the one-time carry */
                _b495: { herdToDb: herdToDb, herdFromDb: herdFromDb, cropToDb: planCropToDb, cropFromDb: planCropFromDb, obToDb: obToDb, obFromDb: obFromDb,
                         coopToDb: coopToDb, coopFromDb: coopFromDb, profileFromDb: profileFromDb, adoptMap: _PROF_COL_TO_KEY, capCols: CAP_COLS, carry: _bmbCarry, plKey: _plKey,
                         keys: { herd: _BMB_HERD_KEYS, crop: _BMB_CROP_KEYS, block: _BMB_BLOCK_KEYS, coop: _BMB_COOP_KEYS },
                         caps: function(){ return { CAN_HERD_PLAN: CAN_HERD_PLAN, CAN_PLANCROP_PLAN: CAN_PLANCROP_PLAN, CAN_ORCH_PAY: CAN_ORCH_PAY, CAN_COOP_TERMS: CAN_COOP_TERMS, CAN_FARM_BMB: CAN_FARM_BMB }; },
                         setCaps: function(on){ CAN_HERD_PLAN = !!on; CAN_PLANCROP_PLAN = !!on; CAN_ORCH_PAY = !!on; CAN_COOP_TERMS = !!on; CAN_FARM_BMB = !!on; } },
                /* -495: what the hydrate needs to know (an absent column keeps this device's fields) */
                bmbCaps: function(){ return { herds: CAN_HERD_PLAN, plan: CAN_PLANCROP_PLAN, orchard: CAN_ORCH_PAY, coop: CAN_COOP_TERMS, farm: CAN_FARM_BMB }; },
                bmbKeys: { herd: _BMB_HERD_KEYS, crop: _BMB_CROP_KEYS, block: _BMB_BLOCK_KEYS, coop: _BMB_COOP_KEYS, plKey: _plKey } };

})(window);
