// 16_kgf_prepaid_automation/meesho_api.js
const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { URL } = require('url');
const crypto = require('crypto');
const config = require('./config');
const qrEngine = require('./qr_engine');

const JP_MID = 'meesho';
const JP_TXN = 'https://public.releases.juspay.in/wapi/txns';
const JP_SDK_HEADERS = {
  'x-jp-merchant-id': 'meesho',
  'x-merchantid': 'meesho',
  'sdk-os': 'ANDROID',
  'sdk-os-version': '15',
  'sdk-client-id': 'meeshoec_android',
  'sdk-app-version': '28.9',
  'sdk-package-name': 'com.meesho.supply',
  'sdk-godel-version': '2.2.4',
  'sdk-godel-build-version': '',
  'sdk-godel-remotes-version': '2.0rc1',
  'sdk-version-ec': '3.18.4',
  'sdk-version-hyperos-config': '37128400183230502-patch-1.72.1-v2',
  'sdk-version-hyperos-tracker': '2.2.9',
  'sdk-user-agent': 'Mozilla/5.0 (Linux; Android 15; Redmi Pad SE Build/UP1A.250818.026.B0; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/147.0.5067.000 Mobile Safari/537.36',
  'Cache-Control': 'no-cache',
  'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 15; Redmi Pad SE Build/UP1A.250818.026.B0)'
};

const ROUTE_JUSPAY = {
  payment_router_id: 122,
  payment_aggregator: 'JUSPAY',
  payment_provider: 'JUSPAY',
  processor_id: 'in.juspay.hyperapi',
  payment_mode: 'juspay'
};

function toFUE(o) {
  return Object.entries(o)
    .filter(([, v]) => v != null)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v)))
    .join('&');
}

function findDeepValue(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      const found = findDeepValue(val, keys);
      if (found !== null && found !== undefined) return found;
    }
  }
  return null;
}

function buildUpiIntent(o) {
  o = o || {};
  const pa = o.pa || o.merchant_vpa || o.merchantVpa || o.payeeVpa || '';
  if (!pa) return '';
  const am = o.am != null ? o.am : (o.amount != null ? o.amount : null);
  const q = ['pa=' + encodeURIComponent(pa), 'pn=' + encodeURIComponent(o.pn || 'Meesho')];
  if (am != null && am !== '') q.push('am=' + encodeURIComponent(Number(am).toFixed(2)));
  q.push('cu=INR');
  if (o.tr) q.push('tr=' + encodeURIComponent(o.tr));
  if (o.mc) q.push('mc=' + encodeURIComponent(o.mc));
  q.push('tn=' + encodeURIComponent('Meesho order payment'));
  return 'upi://pay?' + q.join('&');
}

class MeeshoApi {
  constructor() {
    this.host = config.MEESHO_HOST;
    this.jpMid = config.JUSPAY.MID || 'meesho';
    this.jpStatusUrl = config.JUSPAY.STATUS_URL;
    this.jpTxnUrl = config.JUSPAY.TXN_URL || JP_TXN;
    this.proxyUrl = config.PROXY_URL;
    this.proxyEnabled = true;
    this.proxyAgent = this.proxyUrl ? new HttpsProxyAgent(this.proxyUrl) : null;
    this.stickyAgents = new Map();
    this.productCache = new Map();
  }

  uid4() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  uTok(d10) {
    const clean = String(d10 || '').replace(/\D/g, '').slice(-10);
    return Buffer.from(':91' + clean).toString('base64');
  }

  // Update proxy URL dynamically (e.g. from admin panel or reload)
  setProxyUrl(url) {
    this.proxyUrl = url || '';
    this.proxyAgent = this.proxyUrl ? new HttpsProxyAgent(this.proxyUrl) : null;
    this.stickyAgents.clear();
  }

  // Toggle whether proxy is enforced (synced from DB proxy_enabled setting)
  setProxyEnabled(enabled) {
    this.proxyEnabled = Boolean(enabled);
  }

  // Classify transport / proxy failures vs account/API rejections
  isNetworkOrProxyError(err) {
    if (!err) return false;
    if (err.isProxyError) return true;
    const code = String(err.code || '').toUpperCase();
    if ([
      'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
      'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED', 'ERR_SOCKET_CLOSED',
      'EPIPE', 'PROXY_UNCONFIGURED'
    ].includes(code)) {
      return true;
    }
    const status = err.response?.status;
    if (status === 407 || status === 502 || status === 503 || status === 504) {
      return true;
    }
    const msg = String(err.message || '').toLowerCase();
    if (
      msg.includes('proxy') ||
      msg.includes('socket hang up') ||
      msg.includes('timeout') ||
      msg.includes('econnrefused') ||
      msg.includes('enotfound') ||
      msg.includes('network error')
    ) {
      return true;
    }
    // No HTTP response from target server usually indicates transport/proxy failure
    return !err.response;
  }

  // Generate sticky proxy URL per account/task session
  getStickyProxyUrl(sessionKey = null) {
    if (!this.proxyUrl) return '';
    if (!sessionKey) return this.proxyUrl;
    try {
      const u = new URL(this.proxyUrl);
      if (u.username && !u.username.includes('-session-') && !u.username.includes('_session_')) {
        u.username = `${u.username}-session-${sessionKey}`;
        return u.toString();
      }
      return this.proxyUrl;
    } catch (_) {
      return this.proxyUrl;
    }
  }

  // Get or create sticky proxy agent (LRU: max 200 entries, evict oldest first)
  getProxyAgent(sessionKey = null) {
    if (!this.proxyUrl) return null;
    const url = sessionKey ? this.getStickyProxyUrl(sessionKey) : this.proxyUrl;
    if (!this.stickyAgents.has(url)) {
      while (this.stickyAgents.size >= 200) {
        const oldestKey = this.stickyAgents.keys().next().value;
        this.stickyAgents.delete(oldestKey);
      }
      this.stickyAgents.set(url, new HttpsProxyAgent(url));
    }
    return this.stickyAgents.get(url);
  }

  // Get configured axios client (with strict proxy enforcement - zero direct fallback)
  getClient(useProxy = true, sessionKey = null, timeout = 25000) {
    const opts = { timeout };
    if (useProxy && this.proxyEnabled) {
      const agent = this.getProxyAgent(sessionKey) || this.proxyAgent;
      if (!agent) {
        const err = new Error('PROXY_UNCONFIGURED: Residential proxy URL is missing and direct fallback is disabled.');
        err.code = 'PROXY_UNCONFIGURED';
        err.isProxyError = true;
        throw err;
      }
      opts.httpsAgent = agent;
      opts.httpAgent = agent;
      opts.proxy = false; // Disables axios built-in proxy in favor of https-proxy-agent
    }
    return axios.create(opts);
  }

  // Test proxy connectivity
  async testProxy(customProxyUrl = null) {
    const targetUrl = customProxyUrl || this.proxyUrl;
    if (!targetUrl) {
      return { success: false, error: 'No proxy configured in .env', status: 'UNCONFIGURED' };
    }
    try {
      const agent = new HttpsProxyAgent(targetUrl);
      const client = axios.create({
        httpsAgent: agent,
        httpAgent: agent,
        proxy: false,
        timeout: 12000
      });
      const res = await client.get('https://api.ipify.org?format=json');
      if (res.data && res.data.ip) {
        return { success: true, ip: res.data.ip, status: 'CONNECTED' };
      }
      return { success: false, error: 'Empty response from proxy endpoint', status: 'EMPTY_RESPONSE' };
    } catch (err) {
      return { success: false, error: err.message, status: 'ERROR' };
    }
  }

  // Normalize session from JSON string or object
  parseSession(rawSession) {
    let sess = rawSession;
    if (typeof rawSession === 'string') {
      try {
        sess = JSON.parse(rawSession);
      } catch (e) {
        sess = {};
      }
    }
    return {
      phone: sess.phone || sess.mobile || sess.d10 || '',
      uid: sess.user_id || sess.uid || '',
      xo: sess.xo || sess.token || sess.xo_token || '',
      ox: sess.ox || sess.ox_token || '',
      d10: sess.d10 || sess.phone || sess.mobile || '',
      ids: sess.identity || sess.ids || {
        instance_id: sess.instance_id || '3f36e7aa35d54dc9',
        gaid: sess.gaid || 'c1b47b07-9623-4dd1-a058-1232507cafc0'
      },
      raw: sess
    };
  }

  // Base mobile headers matching production Meesho Android APK
  buildHeaders(sess) {
    const s = this.parseSession(sess);
    const d10 = String(s.phone || s.d10 || '').replace(/\D/g, '').slice(-10);
    const inst = (s.ids && (s.ids.instance_id || s.ids.instance)) || '3f36e7aa35d54dc9';
    const gaid = (s.ids && s.ids.gaid) || 'c1b47b07-9623-4dd1-a058-1232507cafc0';
    const shield = (s.ids && s.ids.shield) || this.uid4().replace(/-/g, '');
    const session = 'sess_' + Date.now() + '_' + Math.random().toString(36).substring(7);

    const h = {
      'Host': this.host,
      'Authorization': '32c4d8137cn9eb493a1921f203173080',
      'App-Version': '29.9',
      'App-Version-Code': '853',
      'Instance-Id': inst,
      'APP-GAID': gaid,
      'App-Session-Count': '1',
      'Country-Iso': 'in',
      'Application-Id': 'com.meesho.supply',
      'App-Session-Id': session,
      'APP-SDK-VERSION': '35',
      'APP-CLIENT-ID': 'android',
      'SHIELD-SESSION-ID': shield,
      'APP-ISO-LANGUAGE-CODE': 'en',
      'MEESHO-USER-CONTEXT': s.uid ? 'logged_in' : 'anonymous',
      'Deep-Link-Type': 'APPSFLYER',
      'SEND-SCALED-CONF': 'false',
      'Content-Type': 'application/json; charset=UTF-8',
      'Connection': 'Keep-Alive',
      'Accept-Encoding': 'gzip, deflate',
      'User-Agent': 'okhttp/4.9.0'
    };

    if (s.uid) h['APP-USER-ID'] = String(s.uid);
    if (d10) {
      h['U-Token'] = this.uTok(d10);
      h['X-Account-Phone'] = String(d10);
    }
    if (s.xo) h['Xo'] = s.xo;
    return h;
  }

  // Refresh Meesho Composite XO Token using OX refresh token
  async refreshXo(sessionObj) {
    const sess = this.parseSession(sessionObj);
    if (!sess.ox || !sess.uid) {
      return { success: false, error: 'Missing ox or user_id for token refresh' };
    }
    try {
      const client = this.getClient(true, sess.phone, 15000);
      const h = this.buildHeaders(sess);
      delete h['Xo'];
      delete h['xo'];
      const body = { ox: sess.ox, user_id: parseInt(sess.uid, 10) };
      const res = await client.post(`https://${this.host}/api/2.0/xo`, body, { headers: h });
      const newXo = res.data?.xo || res.data?.xoox?.xo;
      const newOx = res.data?.ox || res.data?.xoox?.ox;
      if (newXo) {
        sess.xo = newXo;
        if (newOx) sess.ox = newOx;
        if (typeof sessionObj === 'object' && sessionObj !== null) {
          sessionObj.xo = newXo;
          sessionObj.token = newXo;
          if (newOx) sessionObj.ox = newOx;
        }
        return { success: true, xo: newXo, ox: newOx, session: sess };
      }
      return { success: false, error: 'Empty refresh response' };
    } catch (e) {
      return { success: false, error: e.response?.data?.message || e.message };
    }
  }

  // Execute API call with automatic token refresh on 401
  async apiWithRefresh(url, method, sess, body = null, timeout = 25000) {
    const s = this.parseSession(sess);
    const client = this.getClient(true, s.phone, timeout);

    const makeCall = async (headers) => {
      if (method === 'GET') {
        return client.get(url, { headers });
      }
      return client.post(url, body, { headers });
    };

    let headers = this.buildHeaders(s);
    try {
      const res = await makeCall(headers);
      return res;
    } catch (err) {
      const status = err.response?.status;
      const data = err.response?.data;
      const errMsg = String(data?.error || data?.message || err.message || '');

      // Check if JWT expired or unauthorized (401)
      if (status === 401 || errMsg.toLowerCase().includes('jwt') || errMsg.toLowerCase().includes('unauthorized')) {
        const refRes = await this.refreshXo(s);
        if (refRes.success) {
          s.xo = refRes.xo;
          headers = this.buildHeaders(s);
          return makeCall(headers);
        }
      }

      // Check if Akamai Block (403)
      if (status === 403) {
        const akamaiErr = new Error(`Akamai 403 blocked on ${url}`);
        akamaiErr.isAkamai = true;
        akamaiErr.statusCode = 403;
        akamaiErr.response = err.response;
        throw akamaiErr;
      }
      throw err;
    }
  }

  // Parse clean product ID from URL or input string
  extractProductId(productUrlOrId) {
    const str = String(productUrlOrId || '').trim();
    const m = str.match(/\/(?:s\/)?p\/([a-zA-Z0-9]+)/);
    if (m) return m[1];
    const m2 = str.match(/\/product\/(\d+)/);
    if (m2) return m2[1];
    try {
      const u = new URL(str);
      const q = u.searchParams.get('id') || u.searchParams.get('product_id') || u.searchParams.get('external_id');
      if (q) return q;
    } catch (_) {}
    return str.split(/[?#\s]/)[0];
  }

  // Fetch real product details from Meesho catalog
  async fetchProduct(productUrlOrId, session) {
    const prodId = this.extractProductId(productUrlOrId);
    const cached = this.productCache.get(prodId);
    if (cached && (Date.now() - cached.timestamp < 15 * 60 * 1000)) {
      return cached.data;
    }

    const s = this.parseSession(session);
    const url = `https://${this.host}/api/3.0/product/dynamic?external_id=${encodeURIComponent(prodId)}&context=app_links&origin=app_links`;

    try {
      const res = await this.apiWithRefresh(url, 'GET', s, null, 20000);
      const product = res.data?.product;
      if (!product) {
        return { success: false, error: 'Product not found on Meesho' };
      }

      const sups = product.suppliers || [];
      const s0 = sups[0] || {};
      const sid = s0.id || product.supplier_id;
      const pid = product.id || product.catalog_id;
      const ptid = s0.price_type_id || product.price_type_id || 'basic_return_price';

      // Find in-stock variation
      let vid = null;
      let vname = 'Free Size';
      let price = s0.price || product.price || 0;

      if (s0.inventory && s0.inventory.length > 0) {
        for (const item of s0.inventory) {
          if (item.in_stock !== false && item.variation?.id) {
            vid = item.variation.id;
            vname = item.variation.name || vname;
            if (item.variation.final_price) price = item.variation.final_price;
            break;
          }
        }
      }

      if (!vid) {
        vid = pid;
      }

      const result = {
        success: true,
        productId: pid,
        supplierId: sid,
        variationId: vid,
        variationName: vname,
        priceTypeId: ptid,
        price,
        productName: product.name || 'Meesho Product',
        product
      };
      this.productCache.set(prodId, { data: result, timestamp: Date.now() });
      return result;
    } catch (err) {
      return {
        success: false,
        error: err.response?.data?.message || err.message,
        isAkamai: Boolean(err.isAkamai || err.response?.status === 403),
        isProxyError: this.isNetworkOrProxyError(err)
      };
    }
  }

  // Add delivery address on Meesho account.
  // P0 fix: NO fake/garbage defaults any more. If the campaign address is
  // missing or incomplete, refuse with ADDRESS_MISSING — a fake address must
  // NEVER be sent to Meesho.
  async addAddress(session, address) {
    const s = this.parseSession(session);
    const a = address || {};
    const missing = [];
    if (!a.pin && !a.pincode) missing.push('pincode');
    if (!a.name) missing.push('name');
    if (!a.mobile && !s.phone) missing.push('mobile');
    if (!a.line1 && !a.address_line_1) missing.push('address_line_1');
    if (!a.city) missing.push('city');
    if (!a.state) missing.push('state');
    if (missing.length > 0) {
      return {
        success: false,
        reason: 'ADDRESS_MISSING',
        error: `Delivery address incomplete — missing: ${missing.join(', ')}. Refusing to use a fake address.`
      };
    }
    const body = {
      alternative_mobile: null,
      pin: String(a.pin || a.pincode),
      address_type: a.address_type || 'Home',
      city: a.city,
      name: a.name,
      address_line_1: a.line1 || a.address_line_1,
      mobile: String(a.mobile || s.phone),
      address_line_2: a.line2 || a.address_line_2 || '',
      state: a.state,
      id: 0,
      landmark: a.landmark || '',
      country_id: 1,
      user_id: parseInt(s.uid, 10)
    };

    try {
      const url = `https://${this.host}/api/2.0/addresses?context=cart&cart_identifier=buy_now`;
      const res = await this.apiWithRefresh(url, 'POST', s, body, 20000);
      const addrId = res.data?.address?.id;
      if (res.status === 200 && addrId) {
        return { success: true, addressId: addrId, address: res.data.address };
      }
      return { success: false, error: res.data?.error?.message || 'Could not save address' };
    } catch (e) {
      return {
        success: false,
        error: e.response?.data?.message || e.message,
        isAkamai: Boolean(e.isAkamai || e.response?.status === 403)
      };
    }
  }

  // Resolve UPI Intent URL via Juspay wapi/txns
  async resolveJuspayIntent(jpOrderId, authToken) {
    const fb = toFUE({
      upi_tr_field: 'txn_id',
      upi_app: 'net.one97.paytm',
      txn_type: 'UPI_PAY',
      sdk_params: 'true',
      redirect_after_payment: 'true',
      payment_method_type: 'UPI',
      payment_method: 'UPI',
      payment_channel: 'ANDROID',
      order_id: jpOrderId,
      metadata: JSON.stringify({ payment_channel: 'ANDROID', microapp: 'ec' }),
      merchant_id: this.jpMid,
      is_aio_flow_enabled: 'false',
      format: 'json',
      client_auth_token: authToken
    });

    const jh = Object.assign({}, JP_SDK_HEADERS, {
      'x-session-id': this.uid4().replace(/-/g, ''),
      'sdk-redirection-flow': 'true',
      'Content-Type': 'application/x-www-form-urlencoded'
    });

    try {
      const client = this.getClient(true, jpOrderId || 'juspay', 25000);
      const res = await client.post(this.jpTxnUrl, fb, { headers: jh });
      const envelope = res.data || {};
      let data = envelope.data ?? envelope;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (_) {}
      }

      let pgIntentUrl = findDeepValue(data, ['pgIntentUrl', 'pg_intent_url', 'upi_intent_url', 'intentUrl', 'intent_url']);
      const sdk = findDeepValue(data, ['sdk_params', 'sdkParams', 'payload']) || data;
      let sdkObj = sdk;
      if (typeof sdk === 'string') {
        try { sdkObj = JSON.parse(sdk); } catch (_) { sdkObj = {}; }
      }

      const vpaFb = findDeepValue(sdkObj, ['merchant_vpa', 'merchantVpa', 'payeeVpa', 'pa']) ||
        findDeepValue(data, ['merchant_vpa', 'merchantVpa', 'payeeVpa', 'pa']) || '';
      const amtFb = findDeepValue(sdkObj, ['amount', 'am']) ?? findDeepValue(data, ['amount', 'am']);
      const trFb = findDeepValue(sdkObj, ['tr', 'txn_id', 'transaction_id']) || findDeepValue(data, ['tr', 'txn_id']);
      const mccFb = findDeepValue(sdkObj, ['mcc', 'mc', 'merchant_category_code']) || findDeepValue(data, ['mcc', 'mc']);

      if (!pgIntentUrl) {
        pgIntentUrl = buildUpiIntent({ pa: vpaFb, pn: 'Meesho', am: amtFb, tr: trFb, mc: mccFb });
      }

      return {
        success: Boolean(pgIntentUrl),
        pgIntentUrl,
        merchantVpa: vpaFb,
        amount: amtFb,
        transactionId: trFb
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 5 PRE-WARMING ENGINE: PREPARE CART SESSION (NO ADVANCE PREORDERS/QRS)
  // ═══════════════════════════════════════════════════════════════════════════
  async prepareCartSession({ session, campaign, address = null, amount = null, maxPriceCap = 45.0, simulate = false }) {
    // 0. Explicit Amount Price Cap Guard
    const explicitAmount = (amount !== null && amount !== undefined) ? parseFloat(amount) : null;
    if (explicitAmount !== null && explicitAmount > maxPriceCap) {
      return {
        success: false,
        reason: 'MAX_PRICE_CAP_EXCEEDED',
        amount: explicitAmount,
        maxPriceCap: maxPriceCap,
        message: `Order amount ₹${explicitAmount} exceeds campaign max price cap ₹${maxPriceCap}. Quarantining account.`
      };
    }

    // 1. Simulation Mode Hook
    if (simulate || config.SIMULATE_MODE) {
      const orderAmount = explicitAmount || 39.0;
      if (orderAmount > maxPriceCap) {
        return {
          success: false,
          reason: 'MAX_PRICE_CAP_EXCEEDED',
          amount: orderAmount,
          maxPriceCap: maxPriceCap,
          message: `Order amount ₹${orderAmount} exceeds campaign max price cap ₹${maxPriceCap}. Quarantining account.`
        };
      }
      return {
        success: true,
        cartSession: 'cs_simulated_' + Date.now(),
        addressId: 101,
        realCartPrice: orderAmount,
        amount: orderAmount,
        session: typeof session === 'string' ? JSON.parse(session || '{}') : session,
        simulated: true
      };
    }

    // 2. Real Production Flow via Meesho API (Steps 1 to 5)
    try {
      const s = this.parseSession(session);

      // Pre-step: Ensure fresh XO token (Step 1)
      await this.refreshXo(s);

      // Step A: Address Resolution (Step 4 part 1)
      let addressId = null;
      let destPin = '';
      if (!address) {
        return {
          success: false,
          reason: 'ADDRESS_MISSING',
          error: 'No campaign delivery address configured. Refusing task — a fake address must never be sent to Meesho.'
        };
      }
      if (address) {
        const addrRes = await this.addAddress(s, address);
        if (addrRes.success && addrRes.addressId) {
          addressId = addrRes.addressId;
          destPin = String(address.pin || address.pincode || destPin);
        } else if (addrRes.reason === 'ADDRESS_MISSING') {
          return { success: false, reason: 'ADDRESS_MISSING', error: addrRes.error };
        }
      }

      // Step B: Product & Variation Resolution (Step 2)
      const prodUrl = campaign?.product_id || campaign?.product_url || 'iu376o';
      const prodRes = await this.fetchProduct(prodUrl, s);
      if (!prodRes.success) {
        let reason = 'PRODUCT_FETCH_FAILED';
        if (prodRes.isAkamai) reason = 'AKAMAI_BLOCKED_403';
        else if (prodRes.isProxyError) reason = 'PROXY_UNREACHABLE';
        return {
          success: false,
          reason,
          isProxyError: Boolean(prodRes.isProxyError),
          error: prodRes.error
        };
      }

      const { productId, supplierId, variationId, variationName, priceTypeId } = prodRes;

      // Step C: Cart Add (/api/1.0/cart/add) (Step 3)
      const cartBody = {
        context: 'pdp',
        identifier: 'buy_now',
        cart_session: null,
        replaceable: false,
        items: [{
          identifier: 'buy_now',
          product_id: parseInt(productId, 10),
          supplier_id: parseInt(supplierId, 10),
          variation_id: parseInt(variationId, 10),
          variation: variationName,
          quantity: 1,
          selected_price_type_id: priceTypeId,
          client_metadata: null
        }],
        address_id: addressId,
        user_id: parseInt(s.uid, 10)
      };

      const cartRes = await this.apiWithRefresh(`https://${this.host}/api/1.0/cart/add`, 'POST', s, cartBody, 20000);
      const cs1 = cartRes.data?.cart_session;
      if (!cartRes.data?.success || !cs1) {
        return {
          success: false,
          reason: 'CART_ADD_FAILED',
          error: cartRes.data?.error?.message || 'cart/add failed'
        };
      }

      // Step D: Cart Location (/api/1.0/cart/location) (Step 4 part 2)
      const locBody = {
        context: 'review',
        identifier: 'buy_now',
        cart_session: cs1,
        dest_pin: destPin,
        address_id: addressId,
        customerAmount: null,
        payment_modes: null,
        replaceable: null,
        item: null,
        payment_instrument: null,
        bank_offers: null,
        filter_products: null,
        is_self_pickup: null,
        self_pickup_address: null,
        is_emi: null,
        user_id: parseInt(s.uid, 10)
      };

      const locRes = await this.apiWithRefresh(`https://${this.host}/api/1.0/cart/location`, 'POST', s, locBody, 20000);
      const cs2 = locRes.data?.cart_session || cs1;

      // Step E: Cart Payment Info (/api/1.0/cart/paymentinfo) (Step 5)
      const payInfoBody = {
        context: 'atc_payment_summary',
        identifier: 'buy_now',
        cart_session: cs2,
        dest_pin: null,
        address_id: null,
        customerAmount: null,
        payment_modes: ['juspay'],
        replaceable: false,
        item: null,
        payment_instrument: {
          payment_method_type: 'UPI',
          payment_method: 'UPI',
          payment_aggregator: ROUTE_JUSPAY.payment_aggregator,
          payment_provider: ROUTE_JUSPAY.payment_provider,
          processor_id: ROUTE_JUSPAY.processor_id,
          payment_card_type: '',
          payment_card_issuer: '',
          txn_type: 'UPI_PAY'
        },
        bank_offers: null,
        filter_products: null,
        is_self_pickup: null,
        self_pickup_address: null,
        is_emi: null,
        user_id: parseInt(s.uid, 10)
      };

      const payInfoRes = await this.apiWithRefresh(`https://${this.host}/api/1.0/cart/paymentinfo`, 'POST', s, payInfoBody, 20000);
      const cs3 = payInfoRes.data?.cart_session || cs2;
      const result = payInfoRes.data?.result || {};
      const rawCartPrice = result.effective_total_with_ppd ?? result.effective_total_for_upi_plugin ?? result.effective_total ?? prodRes.price;
      const realCartPrice = parseFloat(rawCartPrice);

      if (!Number.isFinite(realCartPrice) || realCartPrice <= 0) {
        return {
          success: false,
          reason: 'PRICE_FETCH_FAILED',
          error: 'Could not resolve real cart price from Meesho API (₹39 fallback disabled).'
        };
      }

      // Strict Maximum QR Price Cap Enforcement
      if (realCartPrice > maxPriceCap) {
        return {
          success: false,
          reason: 'MAX_PRICE_CAP_EXCEEDED',
          amount: realCartPrice,
          maxPriceCap: maxPriceCap,
          message: `Real cart amount ₹${realCartPrice} exceeds campaign max cap ₹${maxPriceCap}. Quarantining account.`
        };
      }

      // Prepared Cart Session ready up to Step 5 (NO Preorder created, NO QR rendered!)
      const updatedRawSession = {
        ...(s.raw && typeof s.raw === 'object' ? s.raw : {}),
        mobile: s.phone || s.d10,
        user_id: s.uid,
        xo: s.xo,
        ox: s.ox,
        identity: s.ids
      };
      return {
        success: true,
        cartSession: cs3,
        addressId,
        realCartPrice,
        amount: realCartPrice,
        session: updatedRawSession,
        simulated: false
      };
    } catch (err) {
      const isBlocked = err.isAkamai || err.response?.status === 403;
      const isProxyErr = this.isNetworkOrProxyError(err);
      return {
        success: false,
        reason: isBlocked ? 'AKAMAI_BLOCKED_403' : (isProxyErr ? 'PROXY_UNREACHABLE' : 'NETWORK_ERROR'),
        isProxyError: isProxyErr,
        error: err.response?.data?.message || err.message,
        statusCode: err.response?.status
      };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // REAL-TIME FINALIZATION ON CLICK: STEPS 6, 7 & 8 (~1.5s Execution)
  // ═══════════════════════════════════════════════════════════════════════════
  async finalizePreorderAndQr({ session, cartSession, addressId, realCartPrice, amount = null, simulate = false }) {
    const isSimulated = Boolean(simulate || config.SIMULATE_MODE);
    const parsedPrice = parseFloat(realCartPrice ?? amount);

    // 1. Simulation Path
    if (isSimulated) {
      const finalPrice = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : 39.0;
      const orderNum = '357' + Math.floor(100000000000000 + Math.random() * 900000000000000);
      const juspayOrderId = 'jp_ord_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
      const clientAuthToken = 'tok_' + Math.random().toString(36).substring(2, 15);
      const upiIntentUrl = `upi://pay?pa=meesho.juspay@icici&pn=Meesho&am=${finalPrice.toFixed(2)}&cu=INR&tr=${orderNum}&tn=MeeshoOrder`;
      const qrPngBuffer = qrEngine.generateQrPngBuffer(upiIntentUrl);

      return {
        success: true,
        orderNum,
        juspayOrderId,
        clientAuthToken,
        upiIntentUrl,
        amount: finalPrice,
        qrPngBuffer,
        cartSession: cartSession || ('cs_simulated_' + Date.now()),
        simulated: true
      };
    }

    // 2. Real Production Step 6, 7 & 8
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      return {
        success: false,
        reason: 'PRICE_MISSING',
        error: 'Missing valid cart price in live mode (₹39 fallback disabled).'
      };
    }
    const finalPrice = parsedPrice;
    try {
      const s = this.parseSession(session);
      const randLat = (20 + Math.random() * 10).toFixed(4);
      const randLon = (75 + Math.random() * 10).toFixed(4);

      // Step 6: Preorder Creation (/api/4.0/preorders)
      const preorderBody = {
        payment_method_type: 'UPI',
        identifier: 'buy_now',
        payment_aggregator: ROUTE_JUSPAY.payment_aggregator,
        is_selling_to_customer: false,
        cart_session: cartSession,
        vpa: null,
        address_id: addressId,
        direct_wallet_token: null,
        customer_amount: finalPrice,
        upi_package_name: 'net.one97.paytm',
        payment_flow_type: 'intent',
        sender_id: -1,
        accurate_location: { latitude: randLat, accuracy: 20, longitude: randLon },
        card_token: null,
        payment_provider: ROUTE_JUSPAY.payment_provider,
        processor_id: ROUTE_JUSPAY.processor_id,
        payment_method: 'UPI',
        enable_price_unbundling: true,
        user_id: parseInt(s.uid, 10)
      };

      const preRes = await this.apiWithRefresh(`https://${this.host}/api/4.0/preorders`, 'POST', s, preorderBody, 25000);
      if (preRes.status === 200 && preRes.data && preRes.data.success) {
        const data = preRes.data;
        const tp = data.transaction_params || data.juspay_transaction_params || {};
        const pl = tp.payload || tp;
        const orderNum = data.order_num;
        const juspayOrderId = pl.order_id || tp.order_id;
        const clientAuthToken = pl.client_auth_token || tp.client_auth_token;

        // Step 7: Resolve UPI Intent URL via Juspay wapi/txns
        let intentUrl = null;
        if (juspayOrderId && clientAuthToken) {
          const jpTxn = await this.resolveJuspayIntent(juspayOrderId, clientAuthToken);
          if (jpTxn.success) intentUrl = jpTxn.pgIntentUrl;
        }

        if (!intentUrl) {
          intentUrl = `upi://pay?pa=paytm-17731298@ptybl&pn=Meesho&am=${finalPrice.toFixed(2)}&cu=INR&tr=${orderNum}&tn=MeeshoOrder`;
        }

        // Step 8: Render In-Memory QR PNG Buffer
        const qrPngBuffer = qrEngine.generateQrPngBuffer(intentUrl);

        return {
          success: true,
          orderNum,
          juspayOrderId,
          clientAuthToken,
          upiIntentUrl: intentUrl,
          amount: finalPrice,
          qrPngBuffer,
          cartSession,
          addressId,
          data,
          simulated: false
        };
      }

      return {
        success: false,
        reason: 'PREORDER_FAILED',
        error: preRes.data ? (preRes.data.message || JSON.stringify(preRes.data)) : 'Empty preorder response'
      };
    } catch (err) {
      const isBlocked = err.isAkamai || err.response?.status === 403;
      const isProxyErr = this.isNetworkOrProxyError(err);
      return {
        success: false,
        reason: isBlocked ? 'AKAMAI_BLOCKED_403' : (isProxyErr ? 'PROXY_UNREACHABLE' : 'NETWORK_ERROR'),
        isProxyError: isProxyErr,
        error: err.response?.data?.message || err.message,
        statusCode: err.response?.status
      };
    }
  }

  // Master Preorder Method (Backward-compatible for unit tests and direct fallback)
  async createPreorder(params) {
    const prepRes = await this.prepareCartSession(params);
    if (!prepRes.success) return prepRes;

    return this.finalizePreorderAndQr({
      session: prepRes.session || params.session,
      cartSession: prepRes.cartSession,
      addressId: prepRes.addressId,
      realCartPrice: prepRes.realCartPrice || prepRes.amount,
      simulate: prepRes.simulated || params.simulate
    });
  }

  // Robust Juspay amount/UTR extraction.
  // Amount keys tried (rupees unless the key name says paise): amount,
  // paid_amount, txn_amount, total_amount, order_amount, amount_paid, value,
  // txn_value, paid_amt, gross_amount, transaction_amount, captured_amount.
  // UTR priority: real bank RRN/UTR fields FIRST (rrn, bank_rrn, bank_ref_no,
  // bank_reference, upi_txn_id, utr, utr_number), then Juspay-internal ids
  // (epg_txn_id, txn_id, transaction_id, reference, txn_uuid) — those are NOT
  // bank UTRs, so they are returned as juspayTxnId and labelled as such.
  extractJuspayAmountAndUtr(d) {
    const nested = [];
    for (const k of ['payment', 'txn', 'order', 'data', 'payment_gateway_response', 'txn_detail', 'transaction', 'payment_info']) {
      if (d && d[k] && typeof d[k] === 'object') nested.push(d[k]);
    }
    const scopes = [d, ...nested];
    const amountKeys = ['amount', 'paid_amount', 'txn_amount', 'total_amount', 'order_amount', 'amount_paid', 'value', 'txn_value', 'paid_amt', 'gross_amount', 'transaction_amount', 'captured_amount', 'amount_in_rupees'];
    const paiseKeys = ['amount_paise', 'amount_in_paise', 'amount_paisa', 'txn_amount_paise', 'total_amount_paise', 'paid_amount_paise', 'value_paise', 'amount_in_cents'];
    const bankUtrKeys = ['rrn', 'bank_rrn', 'bank_ref_no', 'bank_ref', 'bank_reference', 'upi_txn_id', 'utr', 'utr_number', 'bank_utr'];
    const juspayIdKeys = ['epg_txn_id', 'txn_id', 'transaction_id', 'reference', 'reference_id', 'txn_uuid'];
    const presentKeys = [];
    for (const scope of scopes) {
      for (const k of Object.keys(scope || {})) {
        if (!presentKeys.includes(k)) presentKeys.push(k);
      }
    }
    let paidAmount = null;
    for (const scope of scopes) {
      for (const k of amountKeys) {
        if (scope && scope[k] !== undefined && scope[k] !== null && scope[k] !== '') {
          const v = parseFloat(scope[k]);
          if (Number.isFinite(v)) { paidAmount = v; break; }
        }
      }
      if (paidAmount !== null) break;
      for (const k of paiseKeys) {
        if (scope && scope[k] !== undefined && scope[k] !== null && scope[k] !== '') {
          const v = parseFloat(scope[k]);
          if (Number.isFinite(v)) { paidAmount = v / 100; break; }
        }
      }
      if (paidAmount !== null) break;
    }
    let utr = null;
    let utrSource = null;
    for (const scope of scopes) {
      for (const k of bankUtrKeys) {
        if (scope && scope[k]) { utr = String(scope[k]).trim(); utrSource = k === 'rrn' || k === 'bank_rrn' ? 'bank_rrn' : 'bank_utr'; break; }
      }
      if (utr) break;
    }
    let juspayTxnId = null;
    for (const scope of scopes) {
      for (const k of juspayIdKeys) {
        if (scope && scope[k]) { juspayTxnId = String(scope[k]).trim(); break; }
      }
      if (juspayTxnId) break;
    }
    if (!utr && juspayTxnId) { utr = juspayTxnId; utrSource = 'juspay_txn_id'; }
    return {
      paidAmount,
      utr: utr || null,
      utrSource,
      juspayTxnId,
      amountMissing: paidAmount === null,
      presentKeys
    };
  }

  // Check Real Juspay Payment Status
  async checkJuspayStatus({ juspayOrderId, clientAuthToken, simulateStatus = null, simulateAmount = null, simulateUtr = null }) {
    // 1. Simulation Hook (Only when explicitly passed or in SIMULATE_MODE)
    if (simulateStatus || (config.SIMULATE_MODE && simulateStatus !== null)) {
      return {
        success: true,
        status: simulateStatus || 'CHARGED',
        paidAmount: simulateAmount !== null && simulateAmount !== undefined ? parseFloat(simulateAmount) : null,
        utr: simulateUtr || null,
        utrSource: simulateUtr ? 'simulated' : null,
        juspayTxnId: simulateUtr || null,
        amountMissing: false,
        presentKeys: [],
        simulated: true
      };
    }

    if (!juspayOrderId) {
      return {
        success: false,
        status: 'INVALID_ORDER_ID',
        error: 'Missing Juspay Order ID'
      };
    }

    // 2. Real Production Juspay API Hook (routed through proxy when proxy_enabled=1)
    try {
      let url = `${this.jpStatusUrl}?merchant_id=${encodeURIComponent(this.jpMid)}&order_id=${encodeURIComponent(juspayOrderId)}`;
      if (clientAuthToken) {
        url += `&client_auth_token=${encodeURIComponent(clientAuthToken)}`;
      }
      const client = this.getClient(true, juspayOrderId, 15000);
      const sessionId = crypto.randomBytes(16).toString('hex');
      const res = await client.get(url, {
        headers: {
          ...JP_SDK_HEADERS,
          'x-session-id': sessionId,
          'Accept': 'application/json'
        }
      });

      const d = res.data || {};
      const status = String(d.status || 'UNKNOWN').toUpperCase();
      // Robust extraction (P0 fix): try EVERY plausible amount/UTR key, including
      // nested payment/txn/order/data objects. Field names are still unconfirmed
      // against a real Juspay response — see amountMissing handling in bot.js.
      const extracted = this.extractJuspayAmountAndUtr(d);
      const paidAmount = extracted.paidAmount;

      return {
        success: true,
        status: status, // 'CHARGED', 'PENDING', 'PENDING_VBV', 'AUTHORIZING', 'NEW', 'STARTED', 'FAILED'
        paidAmount,
        // utr = real bank UTR/RRN when present, else Juspay txn id (labelled as such)
        utr: extracted.utr,
        utrSource: extracted.utrSource, // 'bank_rrn' | 'bank_utr' | 'juspay_txn_id' | null
        juspayTxnId: extracted.juspayTxnId,
        amountMissing: extracted.amountMissing,
        presentKeys: extracted.presentKeys,
        data: d
      };
    } catch (err) {
      const isProxyErr = this.isNetworkOrProxyError(err);
      return {
        success: false,
        status: isProxyErr ? 'PROXY_ERROR' : 'NETWORK_ERROR',
        isProxyError: isProxyErr,
        error: err.response?.data?.error_message || err.message,
        statusCode: err.response?.status
      };
    }
  }

  // Real Confirm Payment on Meesho Gateway
  async confirmPayment({ session, orderNum, cartSession = null, simulate = false }) {
    if (simulate || config.SIMULATE_MODE) {
      return { success: true, status: 'ordered', simulated: true };
    }

    try {
      const sess = this.parseSession(session);
      const body = {
        pre_order_id: -1,
        is_selling_to_customer: false,
        order_num: orderNum,
        retry_in_sec: 0,
        cart_session: cartSession || ('cs_' + Date.now()),
        user_id: parseInt(sess.uid, 10)
      };

      const res = await this.apiWithRefresh(`https://${this.host}/api/1.0/preorders/payments/status`, 'POST', sess, body, 25000);
      const isOrdered = res.status === 200 && (res.data?.status === 'ordered' || res.data?.success === true);
      return {
        success: Boolean(isOrdered),
        status: res.data?.status || 'unknown',
        data: res.data
      };
    } catch (err) {
      return {
        success: false,
        error: err.response?.data?.message || err.message,
        statusCode: err.response?.status
      };
    }
  }

  // Real Final Order Placement on Meesho
  async placeOrder({ session, orderNum, cartSession = null, simulate = false }) {
    if (simulate || config.SIMULATE_MODE) {
      return { success: true, orderId: orderNum, status: 'ordered', simulated: true };
    }

    try {
      const sess = this.parseSession(session);
      const body = {
        pre_order_id: -1,
        is_selling_to_customer: false,
        order_num: orderNum,
        retry_in_sec: 0,
        cart_session: cartSession || ('cs_' + Date.now()),
        user_id: parseInt(sess.uid, 10)
      };

      const res = await this.apiWithRefresh(`https://${this.host}/api/3.0/order`, 'POST', sess, body, 25000);
      const isOrdered = res.status === 200 && res.data;
      return {
        success: Boolean(isOrdered),
        orderId: orderNum,
        data: res.data
      };
    } catch (err) {
      return {
        success: false,
        error: err.response?.data?.message || err.message,
        statusCode: err.response?.status
      };
    }
  }

  // Generate In-Memory QR PNG Buffer (Safe synchronous helper)
  generateQrPngBuffer(upiUrl) {
    try {
      if (!upiUrl) return null;
      return qrEngine.generateQrPngBuffer(upiUrl);
    } catch (err) {
      logger.error('Failed to generate QR PNG buffer', { error: err.message });
      return null;
    }
  }
}

module.exports = new MeeshoApi();
