// Token Radar's shared model (radar-2): one file, two readers.
//
// main.ts (Node) loads this file with require() and scores the snapshot with it; the dashboard
// loads it as a plain <script> and recomputes every row with it, so the page's numbers and
// board.json's numbers are the same arithmetic from the same source. No protocol name is ever
// special-cased: every constant below is a model parameter, every multiple is computed from the
// snapshot's own figures at run time.
//
// The model, in one paragraph. A protocol that records no token is scored as the launch it may
// one day have. Its implied value starts from its TVL times a category multiple: the median
// market-cap-to-TVL ratio of the tokenized protocols in its own category, pulled toward the
// snapshot-wide median (a prior of 5 protocols) and clamped to [0.02, 2.0], so a category with
// one wild peer cannot set the price. That base is then moved by four multipliers: seven-day
// growth (clamped to [-50, 150]%, weight 0.4, so one hot week cannot explode the value), chain
// breadth (+3% a chain, up to five), age with no token (0.70 for a newborn, 1.00 after three
// years: a long record with no token is a long runway), and a product discount of 0.5 for a
// wrapped, staked or bridged product, which is a derivative of a token that already trades
// rather than a fresh launch. The board ranks the result, highest first.
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.RadarModel = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** The model's constants, as the dashboard states them. */
  var MODEL = {
    version: 'radar-2',
    growth_weight: 0.4,
    growth_floor: -50,
    growth_cap: 150,
    chain_step: 0.03,
    chain_max: 5,
    maturity_floor: 0.7,
    maturity_range: 0.3,
    maturity_days: 1095,
    unknown_age_days: 365,
    category_prior: 5,
    category_low: 0.02,
    category_high: 2.0,
    product_discount: 0.5,
  };
  var MODEL_VERSION = 'radar-2';

  var DAY_MS = 86_400_000;

  /** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
  var VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
  /** Categories the watchlist rule treats as a wrapped, staked or bridged product. */
  var WRAPPED_CATEGORIES = ['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX'];
  /** A whole word wrapped, staked or staking anywhere in the name. */
  var WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
  /** A name that begins with an exchange's name. */
  var EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

  /** A finite number, else `fallback`. */
  function finite(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }

  /** Clamp `v` into [lo, hi]. */
  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  /** The median of a non-empty array of numbers. */
  function median(values) {
    var a = values.slice().sort(function (x, y) { return x - y; });
    var mid = Math.floor(a.length / 2);
    return a.length % 2 === 1 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
  }

  /** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
  function ageDays(asOf, listedAt) {
    if (listedAt === null || listedAt === undefined) return null;
    var a = Date.parse(asOf + 'T00:00:00Z');
    var b = Date.parse(listedAt + 'T00:00:00Z');
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return Math.max(0, Math.floor((a - b) / DAY_MS));
  }

  /** Whether a protocol records no token at all. */
  function isPreToken(p) {
    return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
  }

  /**
   * Whether a protocol is a core launch candidate: pre-token and not a wrapped, staked or
   * bridged product, not a versioned pool and not an exchange product. This is the watchlist's
   * own rule, applied to every protocol rather than only the watchlist's floor.
   */
  function isCore(p) {
    return (
      WRAPPED_CATEGORIES.indexOf(p.category) === -1 &&
      !VERSIONED.test(p.name) &&
      !WRAPPED_WORD.test(p.name) &&
      !EXCHANGE_PREFIX.test(p.name)
    );
  }

  /**
   * Whether the board ranks a protocol at all. Core protocols always rank. A wrapped, staked
   * or bridged product ranks only below the watchlist floor, where its small size keeps it from
   * crowding out real launches; above the floor it would be WBTC, a staked-ETH product or a
   * stablecoin bridge, each a token that already trades in another form. A CEX or a versioned
   * pool never ranks: one is an exchange, the other a pool of another protocol.
   */
  function isBoardCandidate(p, floorUsd) {
    if (!isPreToken(p)) return false;
    if (p.category === 'CEX' || VERSIONED.test(p.name)) return false;
    if (isCore(p)) return true;
    return p.tvl_usd < floorUsd;
  }

  /** 'core' for a launch candidate, 'wrapped' for a discounted wrapped/staked/bridged product. */
  function productKind(p) {
    return isCore(p) ? 'core' : 'wrapped';
  }

  /**
   * The category multiples, computed from the snapshot's own tokenized protocols: for each
   * category, the median market-cap-to-TVL ratio of its protocols that already trade, clamped
   * to [category_low, category_high] and shrunk toward the snapshot-wide median with a prior
   * of `category_prior` protocols, so a category with one peer cannot set the price alone.
   * Categories with no tokenized peer use the snapshot-wide median.
   */
  function categoryMultiples(protocols) {
    var byCategory = {};
    var all = [];
    for (var i = 0; i < protocols.length; i++) {
      var p = protocols[i];
      if (p.mcap_usd === null || !(p.tvl_usd > 0)) continue;
      var ratio = p.mcap_usd / p.tvl_usd;
      all.push(ratio);
      var key = p.category || 'Other';
      if (!byCategory[key]) byCategory[key] = [];
      byCategory[key].push(ratio);
    }
    var global = all.length > 0 ? clamp(median(all), MODEL.category_low, MODEL.category_high) : 0.17;
    var multiples = {};
    var peers = {};
    for (var cat in byCategory) {
      var list = byCategory[cat];
      var med = clamp(median(list), MODEL.category_low, MODEL.category_high);
      multiples[cat] = (list.length * med + MODEL.category_prior * global) / (list.length + MODEL.category_prior);
      peers[cat] = list.length;
    }
    multiples.Other = global;
    peers.Other = 0;
    return { global: global, byCategory: multiples, peers: peers };
  }

  /** The category multiple one protocol gets: its category's, or the snapshot-wide median. */
  function categoryMultiple(p, multiples) {
    var key = p.category || 'Other';
    var m = multiples.byCategory[key];
    return typeof m === 'number' ? m : multiples.global;
  }

  /**
   * The five multipliers and the implied value one protocol gets. `multiples` comes from
   * categoryMultiples on the same snapshot. Pure and deterministic: no clock, no random.
   */
  function impliedValue(p, multiples, asOf) {
    var age = ageDays(asOf, p.listed_at);
    var catMult = categoryMultiple(p, multiples);
    var rawGrowth = finite(p.change_7d, 0);
    var growthPct = clamp(rawGrowth, MODEL.growth_floor, MODEL.growth_cap);
    var growthMult = 1 + (growthPct / 100) * MODEL.growth_weight;
    var chainMult = 1 + MODEL.chain_step * Math.min(p.chains.length, MODEL.chain_max);
    var ageForModel = age === null ? MODEL.unknown_age_days : age;
    var maturityMult =
      MODEL.maturity_floor +
      (Math.min(Math.max(ageForModel, 0), MODEL.maturity_days) / MODEL.maturity_days) * MODEL.maturity_range;
    var productMult = isCore(p) ? 1 : MODEL.product_discount;
    var implied = Math.max(1, Math.round(p.tvl_usd * catMult * growthMult * chainMult * maturityMult * productMult));
    return {
      implied: implied,
      growthPct: growthPct,
      growthMult: growthMult,
      chainMult: chainMult,
      maturityMult: maturityMult,
      productMult: productMult,
      catMult: catMult,
      age: age,
    };
  }

  /** How much capital one farm position needs, from the protocol's own TVL. */
  function capitalFor(p) {
    if (p.tvl_usd >= 5_000_000_000) return 250;
    if (p.tvl_usd >= 1_000_000_000) return 150;
    if (p.tvl_usd >= 100_000_000) return 100;
    return 50;
  }

  /** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
  function holdDaysFor(age) {
    if (age === null || age === undefined) return 30;
    if (age < 180) return 60;
    if (age < 365) return 45;
    return 30;
  }

  /** Chains where a transaction costs about a dollar or less, against Ethereum's several dollars. */
  var CHEAP_CHAINS = [
    'Arbitrum', 'Base', 'Optimism', 'Polygon', 'Binance', 'Solana', 'Avalanche', 'Linea',
    'zkSync', 'Scroll', 'Blast', 'Mode', 'Mantle', 'Fraxtal', 'Berachain', 'Monad', 'Sei',
    'Sui', 'Aptos', 'Starknet', 'Gnosis', 'Celo', 'Fantom', 'Boba', 'Metis', 'Kava',
  ];

  /** The gas a step costs on a protocol's first chain, in whole dollars. */
  function gasFor(p) {
    var chain = p.chains.length > 0 ? p.chains[0] : '';
    if (chain === 'Ethereum') return 8;
    if (chain === 'Bitcoin') return 5;
    if (CHEAP_CHAINS.indexOf(chain) !== -1) return 1;
    return 3;
  }

  /** The first chain a protocol names, or a neutral phrase. */
  function chainOf(p) {
    return p.chains.length > 0 ? p.chains[0] : 'its main chain';
  }

  /**
   * What to do on a protocol, by category. Each profile is the protocol's own action: the
   * main deposit, the weekly qualifying action, and what the activity is for. The match is
   * a substring of the lowercase category, first match wins; no name is special-cased.
   */
  var PROFILES = [
    {
      match: ['lending', 'cdp', 'collateral'],
      action: function (p, capital, chain) {
        return 'Supply $' + capital + ' of USDC to ' + p.name + ' on ' + chain + ' as collateral, then borrow a small amount of a stable asset against it and repay it within the week.';
      },
      weekly: 'Borrow and repay a small amount each week, keeping the health factor above 2, so the position shows repeated use rather than one deposit.',
    },
    {
      match: ['dex'],
      action: function (p, capital, chain) {
        return 'Provide $' + capital + ' of liquidity to ' + p.name + "'s deepest stable-coin pool on " + chain + ' and leave it earning fees.';
      },
      weekly: 'Swap a small amount through the pool each week and add or remove a little liquidity, so the wallet shows trading and LP activity.',
    },
    {
      match: ['yield aggregator'],
      action: function (p, capital, chain) {
        return 'Deposit $' + capital + ' of USDC into ' + p.name + "'s highest-TVL auto-compounding vault on " + chain + ' and let it compound.';
      },
      weekly: 'Harvest once a week and move a small amount between two of its vaults, so the wallet shows repeated vault use.',
    },
    {
      match: ['yield', 'leveraged farm'],
      action: function (p, capital, chain) {
        return 'Deposit $' + capital + ' of USDC into ' + p.name + "'s highest-yield vault on " + chain + ' and hold the vault shares.';
      },
      weekly: 'Harvest the yield once a week and re-deposit it, so the wallet shows a growing, active vault position.',
    },
    {
      match: ['derivative', 'perpetual', 'options', 'synthetics'],
      action: function (p, capital, chain) {
        return 'Deposit $' + capital + ' of USDC as margin on ' + p.name + ' on ' + chain + ' and open one small hedged position, half long and half short across two markets.';
      },
      weekly: 'Open and close one small position a week and keep the margin posted, so the wallet shows steady trading volume.',
    },
    {
      match: ['bridge', 'canonical bridge', 'cross chain'],
      action: function (p, capital, chain) {
        return 'Bridge $' + capital + ' of USDC to ' + chain + ' through ' + p.name + ', then use the bridged funds in one app on the destination chain.';
      },
      weekly: 'Bridge a small amount back or onward each week and use it, so the wallet shows repeated bridging rather than one transfer.',
    },
    {
      match: ['liquid staking', 'liquid restaking', 'restak', 'staking pool'],
      action: function (p, capital, chain) {
        return 'Stake $' + capital + " of the chain's staking asset through " + p.name + ' on ' + chain + ' and hold the receipt token it issues.';
      },
      weekly: 'Top up the stake by a small amount each week and use the receipt token in one DeFi app, so the wallet shows continued staking.',
    },
    {
      match: ['rwa'],
      action: function (p, capital, chain) {
        return 'Mint $' + capital + ' of ' + p.name + "'s yield-bearing asset on " + chain + ' and hold it in the wallet.';
      },
      weekly: 'Check the yield accrued each week and add a small amount, so the wallet shows a growing, held position.',
    },
    {
      match: ['risk curator', 'curator', 'allocator', 'onchain capital'],
      action: function (p, capital, chain) {
        return 'Deposit $' + capital + ' of USDC into a curated vault run by ' + p.name + ' on ' + chain + ' and hold the vault shares.';
      },
      weekly: "Review the curator's allocation each week and move a small amount between two of its vaults, so the wallet shows active use of its curation.",
    },
    {
      match: ['basis trading'],
      action: function (p, capital, chain) {
        return 'Deposit $' + capital + ' of USDC into ' + p.name + "'s basis vault on " + chain + ' and hold the position while it captures funding.';
      },
      weekly: 'Check the funding captured each week and add a small amount, so the wallet shows a held basis position.',
    },
    {
      match: ['stable', 'algo-stables', 'dual-token'],
      action: function (p, capital, chain) {
        return 'Mint $' + capital + ' of the stable asset through ' + p.name + ' on ' + chain + ' against USDC collateral and hold it.';
      },
      weekly: "Mint and redeem a small amount each week and keep the collateral ratio above the app's minimum, so the wallet shows repeated minting.",
    },
    {
      match: ['insurance'],
      action: function (p, capital, chain) {
        return 'Buy $' + capital + ' of cover from ' + p.name + ' on ' + chain + ' for a protocol you already use, and keep the policy active.';
      },
      weekly: 'Check the cover each week and renew or extend a small policy, so the wallet shows an active insured position.',
    },
    {
      match: ['prediction'],
      action: function (p, capital, chain) {
        return 'Fund $' + capital + ' on ' + p.name + ' and take one small position on a market you follow, holding it to resolution.';
      },
      weekly: 'Place one small market position a week and claim any winnings, so the wallet shows repeated market use.',
    },
    {
      match: ['governance'],
      action: function (p, capital, chain) {
        return 'Lock $' + capital + ' of the governance asset through ' + p.name + ' and vote on one live proposal.';
      },
      weekly: 'Vote on one proposal a week and keep the lock active, so the wallet shows repeated governance activity.',
    },
    {
      match: ['launchpad'],
      action: function (p, capital, chain) {
        return 'Commit $' + capital + " to " + p.name + "'s next launch allocation on " + chain + ' and complete the allocation steps.';
      },
      weekly: 'Join one launch or allocation round a week, so the wallet shows repeated launch participation.',
    },
    {
      match: ['payments', 'crypto card'],
      action: function (p, capital, chain) {
        return 'Load $' + capital + ' onto ' + p.name + ' on ' + chain + ' and spend a small amount through its card or payment flow.';
      },
      weekly: 'Make one real payment a week through the protocol, so the wallet shows repeated spending.',
    },
    {
      match: ['chain'],
      action: function (p, capital, chain) {
        return 'Bridge $' + capital + ' to ' + chain + ' and use it in two of the chain' + "'s native apps, keeping a balance on the chain.";
      },
      weekly: 'Use one native app a week on the chain and keep the wallet funded, so the wallet shows repeated on-chain activity.',
    },
    {
      match: ['farm'],
      action: function (p, capital, chain) {
        return 'Deposit $' + capital + ' into ' + p.name + "'s highest-yield farm on " + chain + ' and stake the LP tokens it issues.';
      },
      weekly: 'Harvest the farm rewards once a week and re-stake them, so the wallet shows repeated farming.',
    },
    {
      match: ['nft marketplace'],
      action: function (p, capital, chain) {
        return 'List one item and buy one low-cost item through ' + p.name + ' on ' + chain + ', keeping $' + capital + ' of activity in the wallet.';
      },
      weekly: 'Make one small trade a week through the marketplace, so the wallet shows repeated marketplace use.',
    },
    {
      match: ['privacy'],
      action: function (p, capital, chain) {
        return 'Deposit $' + capital + ' into ' + p.name + "'s shielded pool on " + chain + ' and withdraw a small amount to a fresh address.';
      },
      weekly: 'Make one shielded deposit a week, so the wallet shows repeated private use.',
    },
    {
      match: ['token locker'],
      action: function (p, capital, chain) {
        return 'Lock $' + capital + ' of tokens through ' + p.name + ' on ' + chain + ' for the shortest lock it offers.';
      },
      weekly: 'Check the lock each week and extend it by a small amount, so the wallet shows an active lock.',
    },
    {
      match: ['indexes'],
      action: function (p, capital, chain) {
        return 'Buy $' + capital + ' of ' + p.name + "'s index on " + chain + ' and hold it.';
      },
      weekly: 'Rebalance a small amount each week and hold the index, so the wallet shows a held position.',
    },
    {
      match: ['interest rate'],
      action: function (p, capital, chain) {
        return 'Open a $' + capital + ' fixed-rate position through ' + p.name + ' on ' + chain + ' and hold it to maturity.';
      },
      weekly: 'Check the rate each week and roll a small amount into a new position, so the wallet shows repeated rate use.',
    },
  ];

  /** The category's profile, first substring match wins, else the default deposit. */
  function profileFor(p) {
    var c = (p.category || '').toLowerCase();
    for (var i = 0; i < PROFILES.length; i++) {
      var prof = PROFILES[i];
      for (var j = 0; j < prof.match.length; j++) {
        if (c.indexOf(prof.match[j]) !== -1) return prof;
      }
    }
    return {
      action: function (q, capital, chain) {
        return 'Deposit $' + capital + ' of USDC into ' + q.name + ' on ' + chain + ' and keep the position open.';
      },
      weekly: 'Make one qualifying action each week, such as a deposit, a swap or a vote, so the wallet shows repeated use.',
    };
  }

  /** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
  function stepText(step) {
    var s = step.text + ' Cost: ' + step.cost + '. Time: ' + step.time + '.';
    if (s.length > 600) s = s.slice(0, 596) + '...';
    if (s.length < 20) s = s + " Hold the position and check the protocol's own page.";
    return s;
  }

  /**
   * A protocol's farm plan: six steps, each an action with a cost and a time. The plan is
   * derived from the protocol's own record (category, chains, TVL, age), never from a
   * hand-written list of names.
   */
  function farmSteps(p, age) {
    var chain = chainOf(p);
    var capital = capitalFor(p);
    var gas = gasFor(p);
    var hold = holdDaysFor(age);
    var prof = profileFor(p);
    return [
      {
        text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.',
        cost: 'under $' + Math.max(gas, 1) + ' of gas for the first transaction',
        time: '5 minutes',
      },
      {
        text: prof.action(p, capital, chain),
        cost: '$' + capital + ' of capital and about $' + gas + ' of gas',
        time: '15 minutes to set up',
      },
      {
        text: prof.weekly,
        cost: 'about $' + gas + ' of gas a week',
        time: '10 minutes a week',
      },
      {
        text: 'Hold the position for at least ' + hold + ' days so the activity is counted in more than one snapshot, and do not withdraw between snapshots.',
        cost: 'the $' + capital + ' stays in the position',
        time: hold + ' days',
      },
      {
        text: "Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.",
        cost: 'no fee to check, and never pay to claim',
        time: '10 minutes',
      },
      {
        text: 'Write the wallet, the dates and every transaction hash in a farm log, and plan the exit: reverse the deposit, watch the slippage and the withdrawal fee.',
        cost: 'nothing but the log',
        time: '5 minutes',
      },
    ].map(stepText);
  }

  /** Round to four decimals for the dashboard's display. */
  function round4(n) {
    return Math.round(n * 1e4) / 1e4;
  }

  return {
    MODEL: MODEL,
    MODEL_VERSION: MODEL_VERSION,
    ageDays: ageDays,
    isPreToken: isPreToken,
    isCore: isCore,
    isBoardCandidate: isBoardCandidate,
    productKind: productKind,
    categoryMultiples: categoryMultiples,
    categoryMultiple: categoryMultiple,
    impliedValue: impliedValue,
    capitalFor: capitalFor,
    holdDaysFor: holdDaysFor,
    gasFor: gasFor,
    chainOf: chainOf,
    profileFor: profileFor,
    farmSteps: farmSteps,
    stepText: stepText,
    round4: round4,
  };
});
