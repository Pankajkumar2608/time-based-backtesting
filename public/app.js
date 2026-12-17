(() => {
  const IST = "Asia/Kolkata";
  const state = {
    health: null,
    datasets: [],
    selectedDataset: null,
    result: null,
    activeLedger: "trades",
    token: "",
    downloadPoll: null,
    jsonEdited: false,
    lastStrategy: null,
    legs: [],
    legSequence: 1,
  };

  const $ = (id) => document.getElementById(id);
  const $$ = (selector) => [...document.querySelectorAll(selector)];

  const api = async (url, options = {}) => {
    const headers = { ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const response = await fetch(url, { ...options, headers });
    const contentType = response.headers.get("content-type") || "";
    const body = contentType.includes("application/json") ? await response.json() : await response.text();
    if (!response.ok) throw new Error(body?.error || body?.message || `Request failed (${response.status})`);
    return body;
  };

  function toast(message, type = "success") {
    const element = document.createElement("div");
    element.className = `toast ${type === "error" ? "error" : type === "warning" ? "warning" : ""}`;
    element.textContent = message;
    $("toastRegion").appendChild(element);
    setTimeout(() => element.remove(), 4200);
  }

  function setConnection(connected, text) {
    $("connectionPill").classList.toggle("offline", !connected);
    $("connectionText").textContent = text;
  }

  function setActiveTab(tab) {
    $$("[data-tab]").forEach((button) => button.classList.toggle("active", button.dataset.tab === tab));
    $$(".view").forEach((view) => view.classList.toggle("active", view.id === `view-${tab}`));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function formatNumber(value, digits = 2) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    return Number(value).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function formatCompact(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 2 }).format(value);
  }

  function humanizeReason(value) {
    return String(value || "—").replaceAll("_", " ");
  }

  function formatDate(timestamp, timezone = "Asia/Kolkata", withTime = false) {
    if (!Number.isFinite(Number(timestamp))) return "—";
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      day: "2-digit", month: "short", year: "2-digit",
      ...(withTime ? { hour: "2-digit", minute: "2-digit", hour12: false } : {}),
    }).format(new Date(Number(timestamp)));
  }

  function groupWarnings(rows) {
    const groups = [];
    const indexByCode = new Map();
    for (const warning of rows) {
      if (!indexByCode.has(warning.code)) {
        indexByCode.set(warning.code, groups.length);
        groups.push({ code: warning.code, items: [] });
      }
      groups[indexByCode.get(warning.code)].items.push(warning);
    }
    return groups;
  }

  function dateForZone(timestamp, timezone) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(timestamp));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  function zonedDateTimeToEpoch(dateString, timeString, timezone) {
    const [year, month, day] = dateString.split("-").map(Number);
    const [hour, minute] = timeString.split(":").map(Number);
    const desired = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    let guess = desired;
    for (let i = 0; i < 5; i += 1) {
      const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map((part) => [part.type, part.value]));
      const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
      const difference = desired - represented;
      guess += difference;
      if (difference === 0) break;
    }
    return guess;
  }

  function selectedDataset() {
    return state.datasets.find((dataset) => dataset.name === $("datasetSelect").value) || null;
  }

  function applyDatasetSelection(datasetName, setDates = true) {
    const dataset = state.datasets.find((item) => item.name === datasetName) || null;
    state.selectedDataset = dataset;
    $("datasetSelect").value = dataset?.name || "";
    renderDatasetStats(dataset);
    updatePreflight();
    updateRunSummary();
    if (dataset && setDates && Number.isFinite(dataset.startAt) && Number.isFinite(dataset.endAt)) {
      $("fromDate").value = dateForZone(dataset.startAt, IST);
      $("toDate").value = dateForZone(dataset.endAt, IST);
      $("dataRangePill").textContent = `${formatDate(dataset.startAt, IST)} — ${formatDate(dataset.endAt, IST)}`;
    } else if (!dataset) {
      $("dataRangePill").textContent = "No dataset loaded";
    }
  }

  function renderDatasetStats(dataset) {
    const stats = $("datasetStats");
    const source = $("sourceIndicator");
    source.classList.toggle("loaded", Boolean(dataset));
    $("sourceLabel").textContent = dataset ? `${dataset.source === "synthetic" ? "Synthetic fixture" : dataset.exchange || "Market data"} · ready` : "Waiting for dataset";
    if (!dataset) {
      stats.innerHTML = '<div class="empty-dataset">No market dataset selected</div>';
      return;
    }
    stats.innerHTML = [
      ["OPTION CONTRACTS", formatNumber(dataset.instruments, 0)],
      ["OPTION CANDLES", formatCompact(dataset.optionCandles)],
      ["UNDERLYINGS", (dataset.underlyingSymbols || []).join(", ") || "—"],
      ["MARK SERIES", formatNumber(dataset.markSymbols, 0)],
    ].map(([label, value]) => `<div class="stat-tile"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
  }

  function updatePreflight() {
    const dataset = state.selectedDataset;
    const availableUnderlyings = dataset?.optionUnderlyings || dataset?.underlyingSymbols || [];
    if (dataset && availableUnderlyings.length && !availableUnderlyings.includes($("underlying").value)) {
      $("underlying").value = availableUnderlyings[0];
    }
    const checks = {
      checkDataset: Boolean(dataset),
      checkUnderlying: Boolean(dataset?.underlyingSymbols?.includes($("underlying").value) && availableUnderlyings.includes($("underlying").value)),
      checkOptions: Boolean(dataset?.optionSymbols > 0),
      checkMarks: Boolean(dataset?.markSymbols > 0),
    };
    for (const [id, ok] of Object.entries(checks)) {
      $(id).textContent = ok ? "✓" : "○";
      $(id).classList.toggle("ok", ok);
    }
    const hint = $("runHint");
    const run = $("runButton");
    if (!dataset) {
      run.disabled = true;
      hint.textContent = "Select a dataset to enable simulation.";
    } else if (!checks.checkUnderlying) {
      run.disabled = true;
      hint.textContent = `No ${$("underlying").value} underlying candles in this dataset.`;
    } else if (!checks.checkOptions) {
      run.disabled = true;
      hint.textContent = "This dataset does not include option contracts.";
    } else {
      run.disabled = false;
      hint.textContent = dataset.source === "synthetic" ? "Synthetic fixture · UI smoke test only." : `${dataset.optionSymbols} option symbols available · review candle coverage.`;
    }
  }

  const WEEKDAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];

  function makeLeg(side, right, strikeKind = "otm", steps = 1, contracts = 1) {
    return {
      id: `leg-${state.legSequence++}`,
      side,
      right,
      strikeKind,
      strikeValue: strikeKind === "fixed" ? "" : strikeKind === "premium" ? "100" : String(steps),
      contracts,
      slType: "percent",
      slValue: "30",
      tpType: "percent",
      tpValue: "50",
      trailingPct: "",
      trailingActivationPct: "",
    };
  }

  function templateLegs(template) {
    switch (template) {
      case "short_straddle": return [makeLeg("sell", "call", "atm", 0), makeLeg("sell", "put", "atm", 0)];
      case "short_strangle": return [makeLeg("sell", "call", "otm", 1), makeLeg("sell", "put", "otm", 1)];
      case "iron_condor": return [makeLeg("sell", "put", "otm", 1), makeLeg("sell", "call", "otm", 1), makeLeg("buy", "put", "otm", 2), makeLeg("buy", "call", "otm", 2)];
      case "iron_fly": return [makeLeg("sell", "call", "atm", 0), makeLeg("sell", "put", "atm", 0), makeLeg("buy", "call", "otm", 1), makeLeg("buy", "put", "otm", 1)];
      case "bull_put_spread": return [makeLeg("sell", "put", "otm", 1), makeLeg("buy", "put", "otm", 2)];
      case "bear_call_spread": return [makeLeg("sell", "call", "otm", 1), makeLeg("buy", "call", "otm", 2)];
      case "long_straddle": return [makeLeg("buy", "call", "atm", 0), makeLeg("buy", "put", "atm", 0)];
      case "long_strangle": return [makeLeg("buy", "call", "otm", 1), makeLeg("buy", "put", "otm", 1)];
      default: return [makeLeg("sell", "call", "atm", 0), makeLeg("sell", "put", "atm", 0)];
    }
  }

  function setTemplate(template) {
    if (template !== "custom") state.legs = templateLegs(template);
    if (template === "custom" && !state.legs.length) state.legs = templateLegs("short_straddle");
    $("structure").value = template;
    renderLegEditor();
    $$("[data-template]").forEach((button) => button.classList.toggle("selected", button.dataset.template === template));
    state.jsonEdited = false;
    updateJsonFromForm();
    updateRunSummary();
  }

  function renderLegEditor() {
    const target = $("legsEditor");
    if (!target) return;
    target.innerHTML = state.legs.map((leg, index) => `
      <tr data-leg-id="${escapeAttr(leg.id)}">
        <td><select class="leg-side" aria-label="Leg ${index + 1} direction"><option value="sell" ${leg.side === "sell" ? "selected" : ""}>SELL</option><option value="buy" ${leg.side === "buy" ? "selected" : ""}>BUY</option></select></td>
        <td><select class="leg-right" aria-label="Leg ${index + 1} option type"><option value="call" ${leg.right === "call" ? "selected" : ""}>CE</option><option value="put" ${leg.right === "put" ? "selected" : ""}>PE</option></select></td>
        <td><select class="leg-strike" aria-label="Leg ${index + 1} strike"><option value="atm" ${leg.strikeKind === "atm" ? "selected" : ""}>ATM</option><option value="otm" ${leg.strikeKind === "otm" ? "selected" : ""}>OTM</option><option value="itm" ${leg.strikeKind === "itm" ? "selected" : ""}>ITM</option><option value="fixed" ${leg.strikeKind === "fixed" ? "selected" : ""}>Fixed</option><option value="premium" ${leg.strikeKind === "premium" ? "selected" : ""}>Premium</option></select></td>
        <td><input class="leg-strike-value" type="number" step="any" value="${escapeAttr(leg.strikeValue)}" placeholder="${leg.strikeKind === "fixed" ? "strike" : leg.strikeKind === "premium" ? "premium" : "steps"}" aria-label="Leg ${index + 1} strike value" ${leg.strikeKind === "atm" ? "disabled" : ""}/></td>
        <td><input class="leg-contracts" type="number" min="1" step="1" value="${escapeAttr(leg.contracts)}" aria-label="Leg ${index + 1} lots"/></td>
        <td><div class="leg-risk-cell"><select class="leg-sl-type" aria-label="Leg ${index + 1} stop type"><option value="off" ${leg.slType === "off" ? "selected" : ""}>Off</option><option value="percent" ${leg.slType === "percent" ? "selected" : ""}>%</option><option value="premium" ${leg.slType === "premium" ? "selected" : ""}>Premium</option></select><input class="leg-sl-value" type="number" min="0" step="any" value="${escapeAttr(leg.slValue)}" placeholder="Value" aria-label="Leg ${index + 1} stop value" ${leg.slType === "off" ? "disabled" : ""}/></div></td>
        <td><div class="leg-risk-cell"><select class="leg-tp-type" aria-label="Leg ${index + 1} target type"><option value="off" ${leg.tpType === "off" ? "selected" : ""}>Off</option><option value="percent" ${leg.tpType === "percent" ? "selected" : ""}>%</option><option value="premium" ${leg.tpType === "premium" ? "selected" : ""}>Premium</option></select><input class="leg-tp-value" type="number" min="0" step="any" value="${escapeAttr(leg.tpValue)}" placeholder="Value" aria-label="Leg ${index + 1} target value" ${leg.tpType === "off" ? "disabled" : ""}/></div></td>
        <td class="leg-actions"><button type="button" class="leg-more" data-leg-more title="More risk options">More</button><button type="button" class="leg-delete" data-leg-delete title="Remove leg" ${state.legs.length <= 1 ? "disabled" : ""}>×</button></td>
      </tr>
      <tr class="leg-extra-row" data-extra-for="${escapeAttr(leg.id)}" hidden><td colspan="8"><div class="leg-extra-grid"><label class="field"><span>Trailing SL %</span><input class="leg-trail" type="number" min="0" step="any" value="${escapeAttr(leg.trailingPct)}" placeholder="Off"/></label><label class="field"><span>Trail activation %</span><input class="leg-trail-activation" type="number" min="0" step="any" value="${escapeAttr(leg.trailingActivationPct)}" placeholder="Off"/></label></div></td></tr>
    `).join("");
    $("legCount").textContent = `${state.legs.length} / 6`;
    $("addLegButton").disabled = state.legs.length >= 6;
  }

  function readLegEditor() {
    return state.legs.map((leg) => {
      const row = $("legsEditor").querySelector(`tr[data-leg-id="${CSS.escape(leg.id)}"]`);
      if (!row) return leg;
      return {
        ...leg,
        side: row.querySelector(".leg-side").value,
        right: row.querySelector(".leg-right").value,
        strikeKind: row.querySelector(".leg-strike").value,
        strikeValue: row.querySelector(".leg-strike-value").value,
        contracts: row.querySelector(".leg-contracts").value,
        slType: row.querySelector(".leg-sl-type").value,
        slValue: row.querySelector(".leg-sl-value").value,
        tpType: row.querySelector(".leg-tp-type").value,
        tpValue: row.querySelector(".leg-tp-value").value,
        trailingPct: $("legsEditor").querySelector(`tr[data-extra-for="${CSS.escape(leg.id)}"] .leg-trail`)?.value ?? "",
        trailingActivationPct: $("legsEditor").querySelector(`tr[data-extra-for="${CSS.escape(leg.id)}"] .leg-trail-activation`)?.value ?? "",
      };
    });
  }

  function weekdaySelection() {
    return $$("#weekdayPills input:checked").map((input) => Number(input.value));
  }

  function updateRunSummary() {
    const structure = $("structure").selectedOptions[0]?.textContent || "Custom legs";
    const hold = $("holdToExpiry").checked ? "Hold to expiry" : `${$("entryTime").value} → ${$("exitTime").value}`;
    const lots = state.legs.reduce((sum, leg) => sum + (Number(leg.contracts) || 0), 0);
    const combined = Number($("maxLoss").value) > 0 || Number($("maxProfit").value) > 0 ? "optional USD cap on" : "lot + per-leg stops";
    const risk = `${lots} lots · ${combined}`;
    $("runSummary").innerHTML = `
      <div><span>Structure</span><strong>${escapeHtml(structure)}</strong></div>
      <div><span>Time window</span><strong>${escapeHtml(hold)} IST</strong></div>
      <div><span>Risk</span><strong>${escapeHtml(risk)}</strong></div>`;
  }

  function strategyFromForm() {
    const dataset = state.selectedDataset;
    if (!dataset) throw new Error("Select a dataset first.");
    const underlying = $("underlying").value;
    if (!dataset.underlyingSymbols?.includes(underlying)) throw new Error(`Dataset does not contain ${underlying} underlying candles.`);
    const fromDate = $("fromDate").value;
    const toDate = $("toDate").value;
    if (!fromDate || !toDate) throw new Error("Choose a from and to date.");
    const timezone = IST;
    const startAt = zonedDateTimeToEpoch(fromDate, "00:00", timezone);
    const endAt = zonedDateTimeToEpoch(toDate, "23:59", timezone);
    if (endAt < startAt) throw new Error("To date must be on or after from date.");
    const entryTime = $("entryTime").value;
    const exitTime = $("exitTime").value;
    if (!entryTime || (!$("holdToExpiry").checked && !exitTime)) throw new Error("Entry and exit times are required.");
    const allowedDays = weekdaySelection();
    if (!allowedDays.length) throw new Error("Select at least one allowed entry day.");

    const expiry = $("expiry").value === "at_least_days"
      ? { kind: "at_least_days", days: Math.max(1, Number($("expiryDays").value || 1)) }
      : { kind: $("expiry").value };
    const currentLegs = readLegEditor();
    if (!currentLegs.length) throw new Error("Add at least one option leg.");
    if (currentLegs.length > 6) throw new Error("A strategy can contain no more than six legs.");

    const legs = currentLegs.map((leg, index) => {
      const contracts = Number(leg.contracts);
      if (!Number.isInteger(contracts) || contracts <= 0) throw new Error(`Leg ${index + 1}: lots must be a positive integer.`);
      const selectorStrike = leg.strikeKind === "fixed"
        ? { kind: "fixed", value: Number(leg.strikeValue) }
        : leg.strikeKind === "premium"
          ? { kind: "premium", target: Number(leg.strikeValue) }
          : leg.strikeKind === "otm" || leg.strikeKind === "itm"
            ? { kind: leg.strikeKind, steps: Math.max(1, Math.floor(Number(leg.strikeValue || 1))) }
            : { kind: "atm" };
      if ((leg.strikeKind === "fixed" || leg.strikeKind === "premium") && !(Number(leg.strikeValue) > 0)) {
        throw new Error(`Leg ${index + 1}: enter a valid ${leg.strikeKind === "fixed" ? "strike" : "premium"} value.`);
      }
      const risk = {};
      if (leg.slType === "percent" && Number(leg.slValue) > 0) risk.stopLossPct = Number(leg.slValue) / 100;
      if (leg.slType === "premium" && Number(leg.slValue) > 0) risk.stopLossPremium = Number(leg.slValue);
      if (leg.tpType === "percent" && Number(leg.tpValue) > 0) risk.takeProfitPct = Number(leg.tpValue) / 100;
      if (leg.tpType === "premium" && Number(leg.tpValue) > 0) risk.takeProfitPremium = Number(leg.tpValue);
      if (Number(leg.trailingPct) > 0) risk.trailingStopPct = Number(leg.trailingPct) / 100;
      if (Number(leg.trailingActivationPct) > 0) risk.trailingActivationPct = Number(leg.trailingActivationPct) / 100;
      if (Object.keys(risk).length) risk.triggerSource = $("triggerSource").value;
      return {
        id: leg.id,
        side: leg.side,
        contracts,
        selector: { underlying, right: leg.right, expiry, strike: selectorStrike },
        ...(Object.keys(risk).length ? { risk } : {}),
        liquidity: $("liquidity").value,
      };
    });

    const groupRisk = {};
    if (Number($("maxLoss").value) > 0) groupRisk.maxLoss = Number($("maxLoss").value);
    if (Number($("maxProfit").value) > 0) groupRisk.maxProfit = Number($("maxProfit").value);
    const groupId = `${underlying.toLowerCase()}-${$("structure").value.replaceAll("_", "-")}`;
    const maxEntries = Math.max(1, Number($("maxEntries").value || 1));
    const dayFrequency = allowedDays.length === 7 ? "daily" : "weekdays";
    const dayTrigger = { frequency: dayFrequency, ...(dayFrequency === "weekdays" ? { weekdays: allowedDays } : {}) };
    const entryConditions = [
      { type: "compare", left: { type: "portfolio", field: "openPositionCount" }, operator: "eq", right: 0 },
    ];

    const straddleFilter = $("straddleFilter").value;
    if (straddleFilter !== "off") {
      const threshold = Number($("straddleThreshold").value);
      if (!(threshold > 0)) throw new Error("Enter a positive ATM straddle premium threshold.");
      entryConditions.push({
        type: "compare",
        left: { type: "option_metric", field: "atm_straddle_premium", underlying, priceSource: $("straddlePriceSource").value },
        operator: straddleFilter === "skip_above" ? "lte" : "gte",
        right: threshold,
      });
    }

    const momentumMode = $("momentumMode").value;
    if (momentumMode !== "off") {
      const lookback = Math.max(1, Number($("momentumLookback").value || 1));
      const threshold = Number($("momentumThreshold").value);
      if (!(threshold > 0)) throw new Error("Momentum threshold must be greater than zero.");
      const change = { type: "underlying_change_pct", symbol: underlying, lookbackMinutes: lookback };
      if (momentumMode === "positive") entryConditions.push({ type: "compare", left: change, operator: "gte", right: threshold });
      if (momentumMode === "negative") entryConditions.push({ type: "compare", left: change, operator: "lte", right: -threshold });
      if (momentumMode === "absolute") entryConditions.push({ type: "any", conditions: [
        { type: "compare", left: change, operator: "gte", right: threshold },
        { type: "compare", left: change, operator: "lte", right: -threshold },
      ] });
    }

    const openAction = { type: "open_position", groupId, ...(Object.keys(groupRisk).length ? { groupRisk } : {}), legs };
    const rules = [{
      id: "scheduled-entry",
      priority: 100,
      trigger: { type: "time", at: entryTime, timezone, ...dayTrigger },
      condition: { type: "all", conditions: entryConditions },
      actions: [openAction],
    }];

    if (!$("holdToExpiry").checked) {
      rules.push({
        id: "scheduled-exit",
        priority: 200,
        trigger: { type: "time", at: exitTime, timezone, ...dayTrigger },
        actions: [{ type: "close_position", groupId, reason: "scheduled_exit", liquidity: $("liquidity").value }],
      });
    }

    if ($("trailOtherToCost").checked) {
      rules.push({
        id: "move-other-legs-to-cost",
        trigger: { type: "position_closed" },
        condition: { type: "all", conditions: [
          { type: "compare", left: { type: "event", field: "closedGroupId" }, operator: "eq", right: groupId },
          { type: "compare", left: { type: "event", field: "closeReason" }, operator: "eq", right: "stop_loss" },
        ] },
        actions: [{ type: "move_group_stop_to_cost", groupId, triggerSource: $("triggerSource").value }],
      });
    }

    if ($("reentryEnabled").checked) {
      const delay = Math.max(1, Number($("reentryDelay").value || 1));
      rules.push({
        id: "reenter-after-stop-loss",
        trigger: { type: "position_closed" },
        condition: { type: "all", conditions: [
          { type: "compare", left: { type: "event", field: "closedGroupId" }, operator: "eq", right: groupId },
          { type: "any", conditions: [
            { type: "compare", left: { type: "event", field: "closeReason" }, operator: "eq", right: "stop_loss" },
            { type: "compare", left: { type: "event", field: "closeReason" }, operator: "eq", right: "strategy_stop_loss" },
          ] },
          { type: "compare", left: { type: "portfolio", field: "openPositionCount" }, operator: "eq", right: 0 },
        ] },
        actions: delay === 1 ? [openAction] : [{ type: "schedule", delayMinutes: delay - 1, actions: [openAction] }],
      });
    }

    return {
      id: `${underlying.toLowerCase()}-${$("structure").value}-${Date.now()}`,
      name: $("strategyName").value.trim() || `${underlying} custom options strategy`,
      timezone,
      startAt,
      endAt,
      startingCapital: Math.max(1, Number($("capital").value || 10_000)),
      currency: "USD",
      feeModel: {
        notionalFeeRate: Math.max(0, Number($("feeRatePct").value || 0.01)) / 100,
        premiumCapRate: Math.max(0, Number($("premiumCapPct").value || 3.5)) / 100,
        gstRate: Math.max(0, Number($("gstPct").value || 18)) / 100,
      },
      execution: {
        slippageBps: Math.max(0, Number($("slippage").value || 0)),
        stopAndTargetConflict: $("conflict").value,
        missingOptionCandle: $("missingEntryCandle").value,
        defaultLiquidity: $("liquidity").value,
      },
      margin: {
        enabled: true,
        quoteToAccountFx: 1,
        maxMarginUtilization: Math.min(1, Math.max(0.01, Number($("marginUtil").value || 70) / 100)),
        shortInitialMarginRate: 0.005,
        shortMaintenanceMarginRate: 0.0025,
        liquidationPenaltyRate: 0.002,
      },
      maxOpenGroups: 1,
      maxEntriesPerDay: maxEntries,
      rules,
    };
  }

  function updateJsonFromForm() {
    if (state.jsonEdited) return;
    try {
      const strategy = strategyFromForm();
      state.lastStrategy = strategy;
      $("strategyJson").value = JSON.stringify(strategy, null, 2);
    } catch {
      // Keep the last valid JSON visible while a form is temporarily incomplete.
    }
  }

  async function loadOptionChain() {
    const dataset = state.selectedDataset;
    if (!dataset) throw new Error("Select a dataset before loading its option chain.");
    const params = new URLSearchParams({
      dataset: dataset.name,
      underlying: $("underlying").value,
      expiryIndex: $("chainExpiry").value || "0",
      asOf: String(zonedDateTimeToEpoch($("toDate").value || dateForZone(dataset.endAt, IST), "23:59", IST)),
    });
    $("optionChainContent").innerHTML = '<div class="chain-empty">Loading historical option-chain snapshot…</div>';
    const chain = await api(`/api/option-chain?${params.toString()}`);
    const expiryLabels = (chain.expiries || []).map((expiry, index) => `<option value="${index}" ${index === chain.expiryIndex ? "selected" : ""}>${escapeHtml(formatDate(expiry, "Asia/Kolkata"))}</option>`).join("");
    $("chainExpiry").innerHTML = expiryLabels || '<option value="0">No expiry available</option>';
    $("chainMeta").textContent = `${escapeHtml(chain.underlying)} SPOT ${formatNumber(chain.spotPrice, 2)} · AS OF ${formatDate(chain.snapshotAt, "Asia/Kolkata", true)} IST`;
    if (!chain.rows?.length) {
      $("optionChainContent").innerHTML = '<div class="chain-empty">No option candles are available at this snapshot for the selected expiry.</div>';
      return;
    }
    $("optionChainContent").innerHTML = `<div class="chain-table-wrap"><table class="chain-table"><thead><tr><th colspan="2">CALL PREMIUM</th><th>STRIKE</th><th colspan="2">PUT PREMIUM</th></tr><tr><th>TRADED</th><th>MARK</th><th></th><th>MARK</th><th>TRADED</th></tr></thead><tbody>${chain.rows.map((row) => `<tr><td class="mono">${row.call ? formatNumber(row.call.traded, 2) : "—"}</td><td class="mono">${row.call ? formatNumber(row.call.mark, 2) : "—"}</td><td class="mono strike-cell">${formatNumber(row.strike, 2)}</td><td class="mono">${row.put ? formatNumber(row.put.mark, 2) : "—"}</td><td class="mono">${row.put ? formatNumber(row.put.traded, 2) : "—"}</td></tr>`).join("")}</tbody></table></div><div class="chain-disclaimer">Historical snapshot only. Premiums are the latest available close at or before the selected backtest end timestamp; they are not live quotes.</div>`;
  }

  async function loadDataList() {
    const data = await api("/api/data");
    state.datasets = data.datasets || [];
    $("datasetTabCount").textContent = String(state.datasets.length);
    const select = $("datasetSelect");
    const oldValue = state.selectedDataset?.name || select.value;
    select.innerHTML = '<option value="">Select a dataset</option>' + state.datasets
      .filter((item) => !item.invalid)
      .map((item) => `<option value="${escapeAttr(item.name)}">${escapeHtml(item.name)}${item.source === "synthetic" ? " · DEMO" : ""}</option>`).join("");
    const next = state.datasets.find((item) => item.name === oldValue) || state.datasets.find((item) => item.source === "delta") || state.datasets[0] || null;
    if (next) applyDatasetSelection(next.name, !oldValue || oldValue !== next.name);
    else applyDatasetSelection("");
    renderDatasetList();
    updatePreflight();
    if (data.download) renderDownloadStatus(data.download);
  }

  function renderDatasetList() {
    const target = $("datasetList");
    const datasets = state.datasets;
    if (!datasets.length) {
      target.innerHTML = '<div class="empty-state">No datasets found. Download Delta data or upload a dataset to begin.</div>';
      return;
    }
    target.innerHTML = datasets.map((dataset) => `
      <div class="dataset-list-item">
        <div><div class="dataset-name">${escapeHtml(dataset.name)}</div><span class="dataset-meta">${escapeHtml(dataset.exchange || dataset.source || "unknown source")} · ${dataset.resolution || "?"} · ${dataset.bytes ? formatBytes(dataset.bytes) : "—"}</span></div>
        <div class="dataset-kpi"><span>CONTRACTS</span><strong>${formatNumber(dataset.instruments, 0)}</strong></div>
        <div class="dataset-kpi"><span>OPTION BARS</span><strong>${formatCompact(dataset.optionCandles)}</strong></div>
        <div class="dataset-kpi"><span>MARK SERIES</span><strong>${formatNumber(dataset.markSymbols, 0)}</strong></div>
        <button data-load-dataset="${escapeAttr(dataset.name)}">Use dataset</button>
      </div>`).join("");
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  }

  async function uploadDataset(file) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".json")) throw new Error("Choose a .json dataset file.");
    $("uploadFeedback").textContent = `Reading ${file.name}…`;
    const text = await file.text();
    const preview = JSON.parse(text);
    if (preview.resolution !== "1m" || !Array.isArray(preview.instruments) || !preview.optionCandles || !preview.underlyingCandles || !preview.range) {
      throw new Error("This file does not look like a normalized 1-minute options MarketDataset.");
    }
    $("uploadFeedback").textContent = `Uploading ${formatBytes(file.size)}…`;
    const uploadResponse = await api("/api/dataset/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-File-Name": file.name },
      body: text,
    });
    $("uploadFeedback").textContent = "Upload complete. Dataset is ready to select.";
    await loadDataList();
    const uploadedName = uploadResponse.dataset.name;
    const match = state.datasets.find((item) => item.name === uploadedName) || state.datasets[0];
    if (match) applyDatasetSelection(match.name, true);
    toast("Dataset uploaded successfully.");
  }

  async function startDownload() {
    const button = $("downloadButton");
    button.disabled = true;
    try {
      const payload = {
        days: Number($("downloadDays").value),
        underlyings: $("downloadUnderlying").value.split(","),
      };
      const response = await api("/api/download", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      $("downloadStatus").hidden = false;
      $("downloadStatusTitle").textContent = "Delta download started";
      $("downloadStatusMessage").textContent = response.message;
      setActiveTab("data");
      pollDownloadStatus();
    } catch (error) {
      button.disabled = false;
      toast(error.message, "error");
    }
  }

  async function pollDownloadStatus() {
    clearTimeout(state.downloadPoll);
    try {
      const status = await api("/api/download/status");
      renderDownloadStatus(status);
      if (status.running) state.downloadPoll = setTimeout(pollDownloadStatus, 1600);
      else {
        $("downloadButton").disabled = false;
        if (status.status === "completed") {
          await loadDataList();
          const downloaded = state.datasets.find((dataset) => dataset.name === status.datasetName);
          if (downloaded) applyDatasetSelection(downloaded.name, true);
          toast("Delta historical data is ready.");
        } else if (status.status === "failed") {
          toast(status.message || "Delta data download failed.", "error");
        }
      }
    } catch (error) {
      $("downloadStatusMessage").textContent = error.message;
      state.downloadPoll = setTimeout(pollDownloadStatus, 4000);
    }
  }

  function renderDownloadStatus(status) {
    if (!status || status.status === "idle") return;
    $("downloadStatus").hidden = false;
    $("downloadStatusTitle").textContent = status.running ? "Download in progress" : status.status === "completed" ? "Download complete" : "Download failed";
    $("downloadStatusMessage").textContent = status.message || "Working…";
    $("downloadStatusTime").textContent = status.startedAt ? new Date(status.startedAt).toLocaleTimeString() : "";
    $("downloadButton").disabled = Boolean(status.running);
    $("downloadStatus").querySelector(".progress-bar").style.display = status.running ? "block" : "none";
  }

  async function loadDemo() {
    const button = $("loadDemoButton");
    button.disabled = true;
    button.textContent = "Loading demo…";
    try {
      const response = await api("/api/demo", { method: "POST" });
      await loadDataList();
      applyDatasetSelection(response.dataset.name, true);
      $("strategyName").value = response.strategy.name;
      $("underlying").value = "BTC";
      $("structure").value = "short_straddle";
      $("entryTime").value = "09:00";
      $("exitTime").value = "09:10";
      state.legs = templateLegs("short_straddle");
      renderLegEditor();
      state.jsonEdited = false;
      $("holdToExpiry").checked = false;
      $("maxEntries").value = 1;
      $$("#weekdayPills input").forEach((input) => { input.checked = true; });
      setActiveTab("builder");
      updateRunSummary();
      updatePreflight();
      updateJsonFromForm();
      state.jsonEdited = false;
      updateJsonFromForm();
      toast("Synthetic demo loaded. Run it to smoke-test the UI path.", "warning");
    } catch (error) {
      toast(error.message, "error");
    } finally {
      button.disabled = false;
      button.innerHTML = 'Load synthetic demo <span>→</span>';
    }
  }

  async function runBacktest() {
    const button = $("runButton");
    if (button.disabled) {
      toast($("runHint").textContent || "Select a dataset before running a backtest.", "warning");
      return;
    }
    button.disabled = true;
    $("runProgress").hidden = false;
    $("runHint").textContent = "Running…";
    try {
      let strategy;
      if (state.jsonEdited) {
        try { strategy = JSON.parse($("strategyJson").value); }
        catch (error) { throw new Error(`Strategy JSON is invalid: ${error.message}`); }
      } else {
        strategy = strategyFromForm();
        $("strategyJson").value = JSON.stringify(strategy, null, 2);
      }
      state.lastStrategy = strategy;
      const result = await api("/api/backtest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ datasetName: $("datasetSelect").value, strategy }),
      });
      state.result = result;
      renderResults(result);
      setActiveTab("results");
      $("runHint").textContent = result.totalTrades === 0 && result.warnings?.length
        ? `0 trades: ${result.warnings[0].message}`
        : `Completed in ${result.runtimeMs} ms.`;
      toast(
        result.totalTrades === 0 && result.warnings?.length
          ? `0 trades · ${result.warnings[0].code}: ${result.warnings[0].message}`
          : `Backtest complete · ${result.totalTrades} closed trades.`,
        result.totalTrades === 0 && result.warnings?.length ? "warning" : undefined,
      );
    } catch (error) {
      $("runHint").textContent = error.message;
      toast(error.message, "error");
    } finally {
      button.disabled = !state.selectedDataset || !state.selectedDataset.underlyingSymbols?.includes($("underlying").value);
      $("runProgress").hidden = true;
    }
  }

  function renderResults(result) {
    $("noResults").hidden = true;
    $("resultContent").hidden = false;
    $("resultTitle").textContent = result.strategyName || "Backtest results";
    $("resultSubtitle").textContent = `${result.source === "synthetic" ? "SYNTHETIC FIXTURE · NOT MARKET DATA" : "HISTORICAL MARKET DATA"} · ${formatDate(result.startedAt, state.lastStrategy?.timezone || "Asia/Kolkata")} – ${formatDate(result.endedAt, state.lastStrategy?.timezone || "Asia/Kolkata")} · ${result.runtimeMs} ms`;
    const metrics = [
      ["NET P&L", `${result.netPnl >= 0 ? "+" : "−"}${formatNumber(Math.abs(result.netPnl), 2)}`, `${formatNumber(result.returnPct, 2)}% return`, result.netPnl >= 0 ? "positive" : "negative"],
      ["MAX DRAWDOWN", `${formatNumber(result.maxDrawdown, 2)}%`, "Peak-to-trough", result.maxDrawdown > 10 ? "negative" : ""],
      ["WIN RATE", `${formatNumber(result.winRate, 1)}%`, `${result.totalTrades} closed trades`, ""],
      ["PROFIT FACTOR", result.profitFactor === null ? "∞ / N.A." : formatNumber(result.profitFactor, 2), "Gross wins / gross losses", ""],
      ["TOTAL FEES", formatNumber(result.totalFees, 2), "Entry + exit + GST", ""],
    ];
    $("metricGrid").innerHTML = metrics.map(([label, value, detail, color]) => `<div class="metric-card"><span>${escapeHtml(label)}</span><strong class="${color}">${escapeHtml(value)}</strong><small>${escapeHtml(detail)}</small></div>`).join("");
    renderEquityChart(result.equityCurve || [], result.startingCapital);
    const executionItems = [
      ["Starting capital", formatNumber(result.startingCapital, 2)],
      ["Ending equity", formatNumber(result.endingEquity, 2)],
      ["Realized gross P&L", formatNumber(result.realizedGrossPnl, 2)],
      ["Unrealized P&L", formatNumber(result.unrealizedPnl, 2)],
      ["Total fills", formatNumber(result.fills?.length || 0, 0)],
      ["Open positions", formatNumber(result.openPositions?.length || 0, 0)],
      ["Warnings", formatNumber(result.warnings?.length || 0, 0)],
      ["Data source", result.source || "—"],
    ];
    $("executionSummary").innerHTML = executionItems.map(([label, value]) => `<div class="execution-item"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
    $("tradeCount").textContent = String(result.trades?.length || 0);
    $("fillCount").textContent = String(result.fills?.length || 0);
    $("warningCount").textContent = String(result.warnings?.length || 0);
    const initialLedger = !(result.trades?.length) && result.warnings?.length ? "warnings" : "trades";
    renderLedger(initialLedger);
    renderAssumptions(result);
    $("downloadResultJson").disabled = false;
    $("downloadTradesCsv").disabled = !(result.trades?.length);
    state.activeLedger = initialLedger;
    $$("[data-ledger]").forEach((button) => button.classList.toggle("active", button.dataset.ledger === initialLedger));
  }

  function renderEquityChart(points, startingCapital) {
    const target = $("equityChart");
    if (!points.length) {
      target.innerHTML = '<div class="ledger-empty">No equity points were recorded in this test window.</div>';
      return;
    }
    const width = 760, height = 220, pad = { left: 12, right: 12, top: 14, bottom: 15 };
    const values = points.map((point) => Number(point.equity)).filter(Number.isFinite);
    if (!values.length) { target.innerHTML = '<div class="ledger-empty">Equity values unavailable.</div>'; return; }
    let min = Math.min(...values, startingCapital), max = Math.max(...values, startingCapital);
    if (min === max) { min -= 1; max += 1; }
    const x = (index) => pad.left + index / Math.max(1, points.length - 1) * (width - pad.left - pad.right);
    const y = (value) => pad.top + (max - value) / (max - min) * (height - pad.top - pad.bottom);
    const line = points.map((point, index) => `${index ? "L" : "M"}${x(index).toFixed(2)},${y(Number(point.equity)).toFixed(2)}`).join(" ");
    const area = `${line} L${x(points.length - 1)},${height - pad.bottom} L${x(0)},${height - pad.bottom} Z`;
    const startY = y(startingCapital);
    const startX = pad.left;
    const last = points[points.length - 1];
    const lastX = x(points.length - 1), lastY = y(Number(last.equity));
    target.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Equity curve">
      <defs><linearGradient id="equityFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#3bd6a1" stop-opacity=".22"/><stop offset="100%" stop-color="#3bd6a1" stop-opacity="0"/></linearGradient></defs>
      ${[0,1,2,3].map((i) => `<line x1="${pad.left}" y1="${pad.top + i * (height-pad.top-pad.bottom)/3}" x2="${width-pad.right}" y2="${pad.top + i * (height-pad.top-pad.bottom)/3}" stroke="#243243" stroke-dasharray="2 5"/>`).join("")}
      <line x1="${startX}" y1="${startY}" x2="${width-pad.right}" y2="${startY}" stroke="#75869a" stroke-dasharray="5 5" opacity=".75"/>
      <path d="${area}" fill="url(#equityFill)"/><path d="${line}" fill="none" stroke="#50d7a5" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${lastX}" cy="${lastY}" r="4" fill="#0d171b" stroke="#64e1b4" stroke-width="2"/>
      <text x="${pad.left}" y="10" fill="#718398" font-size="9" font-family="DM Mono">${formatCompact(max)}</text>
      <text x="${pad.left}" y="${height-2}" fill="#718398" font-size="9" font-family="DM Mono">${formatCompact(min)}</text>
    </svg>`;
  }

  function renderLedger(kind) {
    state.activeLedger = kind;
    $$("[data-ledger]").forEach((button) => button.classList.toggle("active", button.dataset.ledger === kind));
    const result = state.result;
    const target = $("ledgerContent");
    if (!result) return;
    if (kind === "trades") {
      const rows = result.trades || [];
      if (!rows.length) return target.innerHTML = '<div class="ledger-empty">No closed trades in this period. Check the entry time, expiry/strike coverage and open positions.</div>';
      target.innerHTML = `<table class="data-table trade-table"><thead><tr><th>Entry</th><th>Exit</th><th>Contract</th><th>Side</th><th>Qty</th><th>Entry px</th><th>Exit px</th><th>Net P&amp;L</th><th>Reason</th></tr></thead><tbody>${rows.map((trade) => `<tr>
        <td class="mono">${formatDate(trade.entryAt, state.lastStrategy?.timezone || "Asia/Kolkata", true)}</td>
        <td class="mono">${formatDate(trade.exitAt, state.lastStrategy?.timezone || "Asia/Kolkata", true)}</td>
        <td class="mono contract-cell">${escapeHtml(trade.symbol)}</td>
        <td><span class="side-pill ${trade.side === "sell" ? "sell" : "buy"}">${escapeHtml(String(trade.side || "").toUpperCase())}</span></td>
        <td class="mono">${trade.contracts}</td>
        <td class="mono">${formatNumber(trade.entryPrice, 4)}</td>
        <td class="mono">${formatNumber(trade.exitPrice, 4)}</td>
        <td class="mono trade-pnl ${trade.netPnl >= 0 ? "pnl-positive" : "pnl-negative"}">${trade.netPnl >= 0 ? "+" : ""}${formatNumber(trade.netPnl, 4)}</td>
        <td><span class="reason-pill">${escapeHtml(humanizeReason(trade.exitReason))}</span></td>
      </tr>`).join("")}</tbody></table>`;
    } else if (kind === "fills") {
      const rows = result.fills || [];
      if (!rows.length) return target.innerHTML = '<div class="ledger-empty">No fills generated.</div>';
      target.innerHTML = `<table class="data-table trade-table"><thead><tr><th>Timestamp</th><th>Contract</th><th>Action</th><th>Side</th><th>Qty</th><th>Fill price</th><th>Spot ref</th><th>Fee</th><th>Reason</th></tr></thead><tbody>${rows.map((fill) => `<tr>
        <td class="mono">${formatDate(fill.timestamp, state.lastStrategy?.timezone || "Asia/Kolkata", true)}</td>
        <td class="mono contract-cell">${escapeHtml(fill.symbol)}</td>
        <td>${escapeHtml(fill.action)}</td>
        <td><span class="side-pill ${fill.side === "sell" ? "sell" : "buy"}">${escapeHtml(String(fill.side || "").toUpperCase())}</span></td>
        <td class="mono">${fill.contracts}</td>
        <td class="mono">${formatNumber(fill.price, 4)}</td>
        <td class="mono">${formatNumber(fill.spotPrice, 2)}</td>
        <td class="mono">${formatNumber(fill.fee, 4)}</td>
        <td><span class="reason-pill">${escapeHtml(humanizeReason(fill.reason || "entry"))}</span></td>
      </tr>`).join("")}</tbody></table>`;
    } else {
      const rows = result.warnings || [];
      if (!rows.length) return target.innerHTML = '<div class="ledger-empty">No engine warnings were emitted for this run.</div>';
      target.innerHTML = `<div class="warning-list">${groupWarnings(rows).map((group) => {
        const samples = group.items.slice(0, 4).map((warning) =>
          `<span class="warning-sample">${escapeHtml(warning.message)}${warning.timestamp ? ` · ${formatDate(warning.timestamp, state.lastStrategy?.timezone || "Asia/Kolkata", true)}` : ""}</span>`).join("");
        const extra = group.items.length > 4 ? `<small>+${group.items.length - 4} more with this code</small>` : "";
        return `<div class="warning-item"><strong>${escapeHtml(group.code)}${group.items.length > 1 ? ` · ${group.items.length}` : ""}</strong>${samples}${extra}</div>`;
      }).join("")}</div>`;
    }
  }

  function renderAssumptions(result) {
    const assumptions = result.assumptions || [];
    const dataNotes = result.dataQuality?.notes || [];
    const content = $("assumptionsContent");
    content.innerHTML = `<ul class="assumptions-list">${[...assumptions, ...dataNotes].map((item) => `<li>${escapeHtml(item)}</li>`).join("") || "<li>No additional assumptions were returned.</li>"}</ul>`;
  }

  async function downloadFullJson() {
    if (!state.result?.fullResultUrl) return;
    const response = await fetch(state.result.fullResultUrl, { headers: state.token ? { Authorization: `Bearer ${state.token}` } : {} });
    if (!response.ok) throw new Error("Could not download full result JSON.");
    const blob = await response.blob();
    triggerDownload(blob, `${state.result.resultId}.json`);
  }

  function downloadTradesCsv() {
    if (!state.result?.trades?.length) return;
    const fields = ["id", "groupId", "legId", "symbol", "side", "contracts", "entryAt", "exitAt", "entryPrice", "exitPrice", "grossPnl", "entryFee", "exitFee", "netPnl", "exitReason", "ambiguousIntrabar"];
    const rows = [fields.join(","), ...state.result.trades.map((trade) => fields.map((field) => csvCell(trade[field])).join(","))];
    triggerDownload(new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8" }), `${state.result.strategyId || "strategy"}-trades.csv`);
  }

  function csvCell(value) {
    if (value === null || value === undefined) return "";
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2_000);
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  }
  function escapeAttr(value) { return escapeHtml(value).replace(/`/g, "&#96;"); }

  function openTokenDialog() {
    $("appTokenInput").value = state.token;
    $("tokenDialog").showModal();
  }

  function updateStructureControls() {
    $("expiryDaysWrap").hidden = $("expiry").value !== "at_least_days";
    $$("[data-template]").forEach((button) => button.classList.toggle("selected", button.dataset.template === $("structure").value));
  }

  function bindEvents() {
    $$('[data-tab]').forEach((button) => button.addEventListener("click", () => setActiveTab(button.dataset.tab)));
    $$('[data-open-tab]').forEach((button) => button.addEventListener("click", () => setActiveTab(button.dataset.openTab)));
    $("datasetSelect").addEventListener("change", () => { applyDatasetSelection($("datasetSelect").value, true); $("optionChainContent").innerHTML = '<div class="chain-empty">Choose “Load chain” to inspect the selected dataset.</div>'; });
    $("underlying").addEventListener("change", () => { updatePreflight(); state.jsonEdited = false; updateJsonFromForm(); updateRunSummary(); });
    $("loadOptionChainButton").addEventListener("click", () => loadOptionChain().catch((error) => { $("optionChainContent").innerHTML = `<div class="chain-empty">${escapeHtml(error.message)}</div>`; }));
    $("chainExpiry").addEventListener("change", () => loadOptionChain().catch((error) => toast(error.message, "error")));
    $("structure").addEventListener("change", () => setTemplate($("structure").value));
    $("expiry").addEventListener("change", () => { updateStructureControls(); state.jsonEdited = false; updateJsonFromForm(); });
    $("addLegButton").addEventListener("click", () => {
      if (state.legs.length >= 6) return;
      state.legs = readLegEditor();
      state.legs.push(makeLeg("buy", "call", "otm", 1, 1));
      $("structure").value = "custom";
      renderLegEditor();
      updateStructureControls();
      state.jsonEdited = false; updateJsonFromForm(); updateRunSummary();
    });
    $$("[data-template]").forEach((button) => button.addEventListener("click", () => setTemplate(button.dataset.template)));
    $("legsEditor").addEventListener("input", (event) => {
      if (event.target.closest("tr[data-leg-id]")) {
        state.jsonEdited = false; updateJsonFromForm(); updateRunSummary();
      }
    });
    $("legsEditor").addEventListener("change", (event) => {
      const row = event.target.closest("tr[data-leg-id]");
      if (row && event.target.classList.contains("leg-strike")) {
        const value = row.querySelector(".leg-strike-value");
        value.disabled = event.target.value === "atm";
        value.placeholder = event.target.value === "fixed" ? "strike" : event.target.value === "premium" ? "premium" : "steps";
        if (event.target.value === "atm") value.value = "";
        else if (!value.value) value.value = event.target.value === "fixed" ? "" : event.target.value === "premium" ? "100" : "1";
      }
      if (row && event.target.classList.contains("leg-sl-type")) {
        const value = row.querySelector(".leg-sl-value");
        value.disabled = event.target.value === "off";
        value.placeholder = event.target.value === "premium" ? "Premium" : "%";
      }
      if (row && event.target.classList.contains("leg-tp-type")) {
        const value = row.querySelector(".leg-tp-value");
        value.disabled = event.target.value === "off";
        value.placeholder = event.target.value === "premium" ? "Premium" : "%";
      }
      state.jsonEdited = false; updateJsonFromForm(); updateRunSummary();
    });
    $("legsEditor").addEventListener("click", (event) => {
      const remove = event.target.closest("[data-leg-delete]");
      const more = event.target.closest("[data-leg-more]");
      if (remove) {
        const row = remove.closest("tr[data-leg-id]");
        state.legs = readLegEditor().filter((leg) => leg.id !== row.dataset.legId);
        renderLegEditor(); $("structure").value = "custom";
      } else if (more) {
        const row = more.closest("tr[data-leg-id]");
        const extra = $("legsEditor").querySelector(`tr[data-extra-for="${CSS.escape(row.dataset.legId)}"]`);
        extra.hidden = !extra.hidden;
        more.classList.toggle("active", !extra.hidden);
      }
      state.jsonEdited = false; updateJsonFromForm(); updateRunSummary();
    });
    $("triggerSource").addEventListener("change", () => { state.jsonEdited = false; updateJsonFromForm(); });
    $("weekdayPills").addEventListener("change", () => { state.jsonEdited = false; updateJsonFromForm(); });
    $$(".builder-column input,.builder-column select").forEach((control) => {
      if (control.closest("#legsEditor")) return;
      control.addEventListener("input", () => {
        state.jsonEdited = false;
        updateJsonFromForm();
        updateRunSummary();
      });
      control.addEventListener("change", () => {
        state.jsonEdited = false;
        updateJsonFromForm();
        updateRunSummary();
      });
    });
    $("advancedToggle").addEventListener("click", () => {
      const content = $("advancedContent");
      content.hidden = !content.hidden;
      $("advancedToggle").classList.toggle("open", !content.hidden);
      if (!content.hidden && !$("strategyJson").value) updateJsonFromForm();
    });
    $("strategyJson").addEventListener("input", () => { state.jsonEdited = true; });
    $("regenerateJson").addEventListener("click", () => { state.jsonEdited = false; updateJsonFromForm(); toast("JSON regenerated from visual settings."); });
    $("runButton").addEventListener("click", runBacktest);
    $("refreshData").addEventListener("click", () => loadDataList().then(() => toast("Dataset list refreshed.")).catch((error) => toast(error.message, "error")));
    $("downloadButton").addEventListener("click", startDownload);
    $("loadDemoButton").addEventListener("click", loadDemo);
    $("datasetFile").addEventListener("change", (event) => uploadDataset(event.target.files[0]).catch((error) => { $("uploadFeedback").textContent = error.message; toast(error.message, "error"); }));
    $("uploadZone").addEventListener("dragover", (event) => { event.preventDefault(); $("uploadZone").classList.add("dragging"); });
    $("uploadZone").addEventListener("dragleave", () => $("uploadZone").classList.remove("dragging"));
    $("uploadZone").addEventListener("drop", (event) => {
      event.preventDefault(); $("uploadZone").classList.remove("dragging");
      uploadDataset(event.dataTransfer.files[0]).catch((error) => { $("uploadFeedback").textContent = error.message; toast(error.message, "error"); });
    });
    $("datasetList").addEventListener("click", (event) => {
      const button = event.target.closest("[data-load-dataset]");
      if (button) { applyDatasetSelection(button.dataset.loadDataset, true); setActiveTab("builder"); toast("Dataset selected."); }
    });
    $$('[data-ledger]').forEach((button) => button.addEventListener("click", () => renderLedger(button.dataset.ledger)));
    $("assumptionsToggle").addEventListener("click", () => {
      const content = $("assumptionsContent"); content.hidden = !content.hidden;
      $("assumptionsToggle").classList.toggle("open", !content.hidden);
    });
    $("downloadResultJson").addEventListener("click", () => downloadFullJson().catch((error) => toast(error.message, "error")));
    $("downloadTradesCsv").addEventListener("click", downloadTradesCsv);
    $("tokenButton").addEventListener("click", openTokenDialog);
    $("saveTokenButton").addEventListener("click", (event) => {
      event.preventDefault(); state.token = $("appTokenInput").value.trim(); $("tokenDialog").close();
      toast("Access token applied to this tab.");
    });
    document.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); runBacktest(); }
    });
  }

  async function initialize() {
    state.legs = templateLegs("short_strangle");
    renderLegEditor();
    bindEvents();
    updateStructureControls();
    const today = new Date();
    const todayIso = today.toISOString().slice(0, 10);
    const thirtyDaysAgo = new Date(today.getTime() - 29 * 86_400_000).toISOString().slice(0, 10);
    $("fromDate").value = thirtyDaysAgo;
    $("toDate").value = todayIso;
    try {
      state.health = await api("/api/health");
      setConnection(true, "API CONNECTED");
      if (state.health.requiresToken) {
        setConnection(true, "TOKEN REQUIRED");
        toast("Host requires APP_TOKEN. Enter it using the key icon.", "warning");
      }
      await loadDataList();
      const status = await api("/api/download/status");
      if (status.running) pollDownloadStatus();
      else renderDownloadStatus(status);
    } catch (error) {
      setConnection(false, "API OFFLINE");
      toast(`Cannot connect to the backtest API: ${error.message}`, "error");
    }
    updateRunSummary();
    updateJsonFromForm();
  }

  initialize();
})();
