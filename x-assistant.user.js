// ==UserScript==
// @name         X助手
// @namespace    local.x.follow-check
// @version      2.1.0
// @author       Shawn Young (@yangtingxiao)
// @homepageURL  https://github.com/yangtingxiao/x-assistant
// @supportURL   https://github.com/yangtingxiao/x-assistant/issues
// @updateURL    https://raw.githubusercontent.com/yangtingxiao/x-assistant/main/x-assistant.meta.js
// @downloadURL  https://raw.githubusercontent.com/yangtingxiao/x-assistant/main/x-assistant.user.js
// @description  未回关检测、逐个取关、白名单和本人24小时回复统计，支持 CSV 导出。
// @match        https://x.com/*
// @match        https://www.x.com/*
// @match        https://twitter.com/*
// @match        https://www.twitter.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const GITHUB_URL = 'https://github.com/yangtingxiao/x-assistant';
  const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
  const faceUrls=new Map();
  function rememberFace(handle,user){
    const url=user?.avatar?.image_url || user?.legacy?.profile_image_url_https;
    if(handle && typeof url==='string' && url.startsWith('https://pbs.twimg.com/'))faceUrls.set(handle.toLowerCase(),url);
  }
  function addFace(link,handle,name){
    const face=document.createElement('span');face.className='xa-face';face.setAttribute('aria-hidden','true');
    face.dataset.initial=Array.from(name||handle)[0].toUpperCase();
    face.dataset.tint=String(Array.from(handle).reduce((n,c)=>n+c.charCodeAt(0),0)%6);
    const url=faceUrls.get(handle.toLowerCase());
    if(url){const img=new Image();img.alt='';img.loading='lazy';img.onerror=()=>img.remove();img.src=url;face.append(img);}
    link.prepend(face);
  }
  const records = new Map();
  const apiRecords = new Map();
  const apiCoverage = new Set();
  const pageLoads = new Map();
  const stateStore = createPersistentState();
  const firstSeen = createFirstSeenStore();
  const followerHistory = createFollowerHistoryStore();
  const savedResults = createScanResultStore();
  let restoredAccount = '', savedScanOffset = 0, resultsDirty = false;
  let owner = '', running = false, runId = 0, message = '请打开自己的“正在关注”页面。';
  let root, status, results, startButton, stopButton, filter, search, heading;
  let renderTimer, observerTimer, actions;
  let replyStatistics, assistantView = 'following';
  let scanSession = null;
  const followingTotals = new Map();
  const followingTotalKey=handle=>`local.x.follow-check.following-total.v1:${handle}`;
  function rememberFollowingTotal(handle,total) {
    if(followingTotals.get(handle)===total)return;
    followingTotals.set(handle,total);
    for(const type of ['localStorage','sessionStorage']) {
      try { stateStore.set(followingTotalKey(handle),String(total));break; } catch {}
    }
    scheduleRender();
  }
  function readOwnProfileFollowingTotal() {
    const handle=ownHandle();
    if(!handle || profileHandle(location.href).toLowerCase()!==handle)return;
    for(const link of document.querySelectorAll('[data-testid="primaryColumn"] a[href]')) {
      if(new URL(link.href,location.origin).pathname.toLowerCase()!==`/${handle}/following`)continue;
      const match=link.textContent.trim().match(/^([0-9][0-9,，\s\u00a0\u202f]*)\s*(?:正在关注|关注中|關注中|正在關注|Following)$/i);
      if(!match)continue;
      const total=Number(match[1].replace(/[^0-9]/g,''));
      if(Number.isSafeInteger(total))rememberFollowingTotal(handle,total);
      return;
    }
  }
  function getFollowingTotal(handle) {
    if(!handle)return undefined;
    if(followingTotals.has(handle))return followingTotals.get(handle);
    for(const type of ['sessionStorage','localStorage']) {
      try {
        const value=stateStore.get(followingTotalKey(handle));
        if(value!==null && value!=='9999' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))return Number(value);
      } catch {}
    }
    return undefined;
  }
  function observeFollowingTotal(payload) {
    const user=payload?.data?.user?.result;
    const handle=(user?.core?.screen_name || user?.legacy?.screen_name || '').toLowerCase();
    observeFollowerCount(handle,user?.relationship_counts?.followers ?? user?.legacy?.followers_count);
    if(handle)observeVerification(handle,apiVerification(user));
    const total=user?.relationship_counts?.following ?? user?.legacy?.friends_count;
    if(HANDLE.test(handle) && Number.isSafeInteger(total) && total>=0) {
            if(handle===ownHandle() || handle===followingOwner(location.pathname)) {
        if (total===9999 && user?.relationship_counts?.following===undefined) return;
        rememberFollowingTotal(handle,total);
      }
    }
  }
  function isProfileRequest(value) {
    try {
      const url=new URL(String(value),location.origin);
      return url.origin===location.origin && /\/graphql\/[^/]+\/UserByScreenName$/.test(url.pathname);
    } catch {return false;}
  }

  function followingOwner(path) {
    return path.match(/^\/([A-Za-z0-9_]{1,15})\/following\/?$/)?.[1].toLowerCase() || '';
  }

  function profileHandle(href) {
    try {
      const url = new URL(href, location.origin);
      if (url.origin !== location.origin) return '';
      const part = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/)?.[1];
      if (!part || /^(home|explore|notifications|messages|settings|search|compose|i)$/i.test(part)) return '';
      return part;
    } catch { return ''; }
  }

  function ownHandle() {
    return profileHandle(document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')?.href || '').toLowerCase();
  }

  function validPage() {
    const pageOwner = followingOwner(location.pathname);
    return pageOwner && pageOwner === ownHandle() ? pageOwner : '';
  }

  function booleanField(...values) {
    return values.find(value => typeof value === 'boolean');
  }

  // 组织账号也可能带有 is_blue_verified。图标优先采用认证类型，筛选仍沿用原来的蓝 V 标志。
  function apiVerification(user) {
    const type=user?.verification?.verified_type || user?.legacy?.verified_type || user?.verified_type;
    const verifiedType=type==='Business' || type==='Government' ? type : undefined;
    const blue=user?.is_blue_verified;
    return {verifiedType,isBlueVerified:verifiedType ? false : typeof blue==='boolean' ? blue : undefined};
  }
  function badgeKind(user) {
    if(user?.verifiedType==='Business')return 'gold';
    if(user?.verifiedType==='Government')return 'grey';
    return user?.isBlueVerified===true?'blue':'';
  }
  function hasVerification(user) {
    return typeof user?.isBlueVerified==='boolean' || !!badgeKind(user);
  }
  function verificationFields(user) {
    return {isBlueVerified:user?.isBlueVerified,verifiedType:user?.verifiedType,verificationCheckedAt:user?.verificationCheckedAt};
  }

  // 只读取 Following 响应中的明确关系字段，不将字段缺失当作 false。
  function extractUsers(payload) {
    const found = new Map();
    const stack = [payload];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      // 外层 data.user.result 也可能叫 User，但只有 timeline；必须继续深入。
      if ((node.core?.screen_name || node.legacy?.screen_name)
        && (node.__typename === 'User' || node.rest_id)) {
        const legacy = node.legacy || {};
        const rel = node.relationship_perspectives || {};
        const handle = node.core?.screen_name || legacy.screen_name; rememberFace(handle,node);
        const following = booleanField(rel.following, legacy.following, node.following);
        const followedBy = booleanField(rel.followed_by, legacy.followed_by, node.followed_by);
        if (HANDLE.test(handle || '') && typeof following === 'boolean') {
          found.set(handle.toLowerCase(), {
            handle, name: node.core?.name || legacy.name || handle,
            followersCount:node.relationship_counts?.followers ?? legacy.followers_count,
            ...apiVerification(node),
            following, followedBy, source: 'api',
            profileInterstitialType: node.suspended === true || legacy.suspended === true ? 'suspended'
              : [node.profile_metadata?.profile_interstitial_type, legacy.profile_interstitial_type, node.profile_interstitial_type]
                .find(value => typeof value === 'string'),
          });
        }
        continue;
      }
      stack.push(...Object.values(node).filter(value => value && typeof value === 'object'));
    }
    return [...found.values()];
  }

  const resolvedPrefix = 'local.x.follow-check.resolved.v1:';
  const resolvedKey = (account, handle) => resolvedPrefix + account + '/' + handle.toLowerCase();
  const resolvedInMemory = new Map();
  const blockedPrefix = 'local.x.follow-check.blocked.v1:';
  const blockedKey = (account,handle) => blockedPrefix + account + '/' + handle.toLowerCase();
  function rememberBlocked(account,handle,blocked) {
    if (!HANDLE.test(account) || !HANDLE.test(handle)) return;
    const key=blockedKey(account,handle), value=String(blocked);
    if (stateStore.get(key)===value) return;
    stateStore.set(key,value);
    rememberResolved(account,handle);
    scheduleRender();
  }
  function observeBlockedList() {
    if (!/^\/settings\/blocked\/(?:all|imported)\/?$/.test(location.pathname)) return;
    const account=ownHandle();
    for (const cell of document.querySelectorAll('main [data-testid="UserCell"]')) {
      if (!Array.from(cell.querySelectorAll('button')).some(button=>/^(已屏蔽|已封鎖|Blocked)$/i.test(button.getAttribute('aria-label') || ''))) continue;
      const handle=Array.from(cell.querySelectorAll('a[href]')).map(link=>profileHandle(link.href)).find(value=>HANDLE.test(value));
      if (handle) rememberBlocked(account,handle,true);
    }
  }
  function wasResolved(account, user) {
    if (stateStore.get(blockedKey(account,user.handle))==='true') return true;
    const key = resolvedKey(account, user.handle);
    let resolvedAt = resolvedInMemory.get(key) || 0;
    for (const type of ['localStorage','sessionStorage']) {
      try { resolvedAt = Math.max(resolvedAt, Number(stateStore.get(key)) || 0); } catch {}
    }
    return resolvedAt > 0 && !(user.relationshipCheckedAt > resolvedAt);
  }
  function rememberResolved(account, handle) {
    const key = resolvedKey(account, handle), at = Date.now();
    resolvedInMemory.set(key, at);
    try { stateStore.set(key,String(at)); }
    catch {
      try { sessionStorage.setItem(key, String(at)); }
      catch (error) { console.warn('[X 未回关检测] 移出状态未能保存', error.name); }
    }
  }

  function putRecord(user) {
    resultsDirty = true;
    const key = user.handle.toLowerCase();
    if (running && scanSession?.account === owner) scanSession.seen.add(key);
    if (actions?.isExcluded(user.handle)) { records.delete(key); return; }
    const old = records.get(key);
    const verificationIsCurrent = hasVerification(user)
      && (user.verificationCheckedAt || 0)>=(old?.verificationCheckedAt || 0);
    const verified=verificationFields(verificationIsCurrent?user:old);
    if (wasResolved(owner || validPage(), {...user, relationshipCheckedAt:user.relationshipCheckedAt || old?.relationshipCheckedAt})) return;
    if (!user.following) { records.delete(key); return; }
    const firstSeenAt = firstSeen.record(owner || validPage(), user.handle, old?.firstSeenAt, user.firstSeenAt);
    followerHistory.observe(owner || validPage(), user.handle, user.followedBy);
    // 明确的页面“关注了你”标记也能排除候选；缺失标记不能覆盖接口关系。
    if (user.source === 'dom' && old?.source === 'api') {
      records.set(key, {...old,
        followedBy:user.followedBy===true ? true : old.followedBy,
        ...(badgeKind(user) || !hasVerification(old) ? verified : verificationFields(old))});
      return;
    }

    records.set(key, {
      ...user,
      followersCount:user.followersCount ?? old?.followersCount,
      relationshipCheckedAt: user.relationshipCheckedAt || old?.relationshipCheckedAt,
      firstSeenAt,
      followedBy: typeof user.followedBy === 'boolean' ? user.followedBy : old?.followedBy,
      ...verified,
      // 明确空串表示本次未带警告；字段缺失或 DOM 扫描不能抹去已有异常状态。
      profileInterstitialType: typeof user.profileInterstitialType === 'string' ? user.profileInterstitialType : old?.profileInterstitialType,
    });
  }

  const followingRequests=new Map();
  let directScanController;
  function rememberFollowingRequest(url,headers,account) {
    try {
      const parsed=new URL(url,location.origin);
      const variables=JSON.parse(parsed.searchParams.get('variables') || '{}');
      if(!/^\d+$/.test(variables.userId || '') || !headers.get('authorization'))return;
      followingRequests.set(account,{url:parsed,variables,headers:new Headers(headers)});
    } catch {}
  }
  function receive(payload, pageOwner, requestedAt = Date.now(), direct = false) {
    if (pageOwner !== followingOwner(location.pathname)) return;
    if(directScanController && !direct)return;
    observeFollowingTotal(payload);
    if (payload?.errors?.length) {
      if (running && owner === pageOwner) stop('关注列表接口返回错误，已暂停。保留未扫描到的历史账号。');
      return;
    }
    if (!apiRecords.has(pageOwner)) apiRecords.set(pageOwner, new Map());
    const cache = apiRecords.get(pageOwner);
    const batch = extractUsers(payload);
    const progress = pageProgress(pageOwner);
    progress.revision++;
    let added = 0;
    for (const user of batch) {
      const key = user.handle.toLowerCase();
      if(direct)observeFollowerCount(key,user.followersCount);
      observeVerification(key,user,requestedAt);
      if (running && scanSession?.account === pageOwner) scanSession.seen.add(key);
      if (!progress.seen.has(key)) { progress.seen.add(key); added++; }
    }
    // 以接口原始用户去重，不把全部在白名单中的一页误判为末页。
    progress.ended = progress.seen.size > 0 && added === 0;
    if (batch.length && batch.every(user => typeof user.followedBy === 'boolean')) apiCoverage.add(pageOwner);
    else apiCoverage.delete(pageOwner);
    for (const user of batch) {
      if (actions?.isExcluded(user.handle)) continue;
      if (typeof user.followedBy === 'boolean') user.relationshipCheckedAt = requestedAt;
      if (hasVerification(user)) user.verificationCheckedAt = requestedAt;
      if (wasResolved(pageOwner, user)) continue;
      if (user.following && validPage() === pageOwner) user.firstSeenAt = firstSeen.record(pageOwner, user.handle);
      if (user.following && validPage() === pageOwner) followerHistory.observe(pageOwner, user.handle, user.followedBy);
      cache.set(user.handle.toLowerCase(), user);
      if (owner === pageOwner) putRecord(user);
    }
    if (!direct && progress.ended && running && owner === pageOwner) finishScan();
    scheduleRender();
  }

  function userListOperation(value) {
    try {
      const url = new URL(String(value), location.origin);
      return url.origin === location.origin
        ? url.pathname.match(/\/graphql\/[^/]+\/(Following|Followers|BlueVerifiedFollowers|UserCreatorSubscribers)$/)?.[1]
        : undefined;
    } catch { return undefined; }
  }

  const followerCounts = new Map();
  const validFollowers=count=>Number.isSafeInteger(count) && count>=0;
  let pendingWhiteFrame=0;
  const pendingWhiteCounts=new Map(),pendingVerifications=new Map(),recentVerifications=new Map();
  function scheduleProfileSync(){
    if(pendingWhiteFrame)return;
    pendingWhiteFrame=setTimeout(async()=>{
      await stateStore.ready;
      pendingWhiteFrame=0;
      actions?.updateWhiteCounts(pendingWhiteCounts,false,pendingVerifications);
      if(assistantView==='replies' && pendingVerifications.size)replyStatistics?.paint();
      pendingWhiteCounts.clear();
      pendingVerifications.clear();
    },150);
  }
  function observeVerification(handle,verification,at=Date.now()){
    if(!hasVerification(verification) || !HANDLE.test(handle))return;
    const key=handle.toLowerCase();
    if((recentVerifications.get(key)?.verificationCheckedAt||0)>=at)return;
    const next={...verificationFields(verification),verificationCheckedAt:at};
    recentVerifications.set(key,next);
    pendingVerifications.set(key,next);
    scheduleProfileSync();
    const old=records.get(key);
    if(old && (old.verificationCheckedAt||0)<at && badgeKind(old)!==badgeKind(next)){
      records.set(key,{...old,...next});
      resultsDirty=true;
      scheduleRender();
    }
  }
  function observeFollowerCount(handle,count){
    if(!handle || !HANDLE.test(handle) || !validFollowers(count))return;
    const key=handle.toLowerCase();
    if(followerCounts.get(key)===count)return;
    followerCounts.set(key,count);
    pendingWhiteCounts.set(key,count);
    scheduleProfileSync();
  }
  const followerCountFormat = new Intl.NumberFormat('zh-CN');
  const followerCompact=new Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:1});
  const followerCountSelector = '[data-x-assistant-follower-count]';
  let followerCountFrame = 0, hadFollowerList = false;

  function isFollowerListPage() {
    return /^\/[A-Za-z0-9_]{1,15}\/(?:verified_followers|followers|following|creator-subscriptions\/subscribers)\/?$/i.test(location.pathname);
  }

  function rememberListFollowerCounts(payload,requestedAt) {
    const stack = [payload];
    let changed = false;
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      const handle = (node.core?.screen_name || node.legacy?.screen_name || '').toLowerCase();
      if(handle)observeVerification(handle,apiVerification(node),requestedAt);
      const count = node.relationship_counts?.followers ?? node.legacy?.followers_count;
      if (HANDLE.test(handle) && Number.isSafeInteger(count) && count >= 0 && followerCounts.get(handle) !== count) {
        observeFollowerCount(handle,count);
        changed = true;
      }
      for (const child of Object.values(node)) {
        if (child && typeof child === 'object') stack.push(child);
      }
    }
    if (changed) scheduleFollowerCounts();
  }

  function scheduleFollowerCounts() {
    if (!followerCountFrame && (isFollowerListPage() || hadFollowerList)) {
      followerCountFrame = requestAnimationFrame(paintFollowerCounts);
    }
  }

  function paintFollowerCounts() {
    followerCountFrame = 0;
    hadFollowerList = isFollowerListPage();
    if (!hadFollowerList) {
      document.querySelectorAll(followerCountSelector).forEach(badge => badge.remove());
      return;
    }
    for (const cell of document.querySelectorAll('[data-testid="primaryColumn"] [data-testid="UserCell"]')) {
      const link = [...cell.querySelectorAll('a[href]')].find(item => {
        const handle = profileHandle(item.href).toLowerCase();
        return handle && item.textContent.trim().toLowerCase() === `@${handle}`;
      });
      const count = link && followerCounts.get(profileHandle(link.href).toLowerCase());
      const handleRow = link?.parentElement?.parentElement;
      const nameRow = handleRow?.previousElementSibling;
      const row = nameRow?.querySelector('a[href]')?.href === link?.href ? nameRow : handleRow;
      let badge = cell.querySelector(followerCountSelector);
      if (count === undefined || !row || row === cell || !cell.contains(row)) {
        badge?.remove();
        continue;
      }
      if (!badge) {
        badge = document.createElement('span');
        badge.setAttribute('data-x-assistant-follower-count', '');
        badge.style.cssText = 'flex:none;max-width:65%;margin-inline-start:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:12px/20px TwitterChirp,system-ui,sans-serif;background:color-mix(in srgb,currentColor 7%,transparent);padding:0 7px;border-radius:6px';
      }
      const label = `粉丝 ${followerCountFormat.format(count)}`;
      if (badge.textContent !== label) {
        badge.textContent = label;
        badge.title = label;
      }
      if (row.lastElementChild !== badge) row.append(badge);
    }
  }

  function pageProgress(pageOwner) {
    if (!pageLoads.has(pageOwner)) pageLoads.set(pageOwner, {pending:0, revision:0, seen:new Set(), ended:false});
    return pageLoads.get(pageOwner);
  }

  function networkFailure(code, pageOwner) {
    if(directScanController)return;
    if (running && owner === pageOwner && (code === 429 || code === 401 || code === 403)) {
      stop(`请求受到限制或登录失效（${code}），已暂停。当前结果可能不完整。`);
    }
  }

  function installNetworkReader() {
    const originalFetch = window.fetch;
    nativeFollowingFetch=originalFetch.bind(window);
    window.fetch = function (...args) {
      const target = args[0];
      const url=typeof target === 'string' || target instanceof URL ? target : target?.url;
      const list = userListOperation(url);
      const pageOwner = followingOwner(location.pathname);
      const progress = list === 'Following' && pageOwner ? pageProgress(pageOwner) : null;
      if (progress) progress.pending++;
      if(progress && /^GET$/i.test(args[1]?.method || target?.method || 'GET'))
        rememberFollowingRequest(url,new Headers(args[1]?.headers || target?.headers),pageOwner);
      const requestedAt = Date.now();
      const request = originalFetch.apply(this, args);
      if(isProfileRequest(typeof target==='string' || target instanceof URL?target:target?.url))request.then(async response=>{
        if(response.ok)observeFollowingTotal(await response.clone().json());
      }).catch(()=>{});
      if (list) request.then(async response => {
        if (progress) networkFailure(response.status, pageOwner);
        if (!response.ok) throw new Error('下一页请求失败');
        const payload = await response.clone().json();
        rememberListFollowerCounts(payload,requestedAt);
        if (progress) receive(payload, pageOwner, requestedAt);
      }).catch(() => {
        if (progress && !directScanController && running && owner === pageOwner) stop('未能加载下一页，扫描已结束。当前结果可能不完整。');
      }).finally(() => {
        if (progress) { progress.pending--; if(!progress.pending)progress.wake?.(); }
      });
      return request;
    };
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    const watched = new WeakMap(),originalSetHeader=XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.open = function (...args) {
      const list = userListOperation(args[1]);
      watched.set(this, { list, watch: list === 'Following', profile:isProfileRequest(args[1]), owner: followingOwner(location.pathname),
        url:args[1],method:args[0],headers:new Headers() });
      return originalOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.setRequestHeader=function(name,value){
      const result=originalSetHeader.call(this,name,value);
      const info=watched.get(this);if(info?.watch)info.headers.append(name,value);
      return result;
    };
    XMLHttpRequest.prototype.send = function (...args) {
      const info = watched.get(this);
      const requestedAt = Date.now();
      if(info?.profile)this.addEventListener('load',()=>{
        if(this.status<200 || this.status>=300)return;
        try {observeFollowingTotal(this.responseType==='json'?this.response:JSON.parse(this.responseText));} catch {}
      },{once:true});
      if (info?.watch && info.owner) {
        if(/^GET$/i.test(info.method))rememberFollowingRequest(info.url,info.headers,info.owner);
        const progress = pageProgress(info.owner);
        progress.pending++;
        this.addEventListener('loadend', () => {
          progress.pending--;
          if(!progress.pending)progress.wake?.();
          if (!directScanController && running && owner === info.owner && (this.status < 200 || this.status >= 300)) stop('未能加载下一页，扫描已结束。当前结果可能不完整。');
        }, { once:true });
      }
      if (info?.list) this.addEventListener('load', () => {
        const trackFollowing = info.watch && info.owner;
        if (trackFollowing) networkFailure(this.status, info.owner);
        if (this.status < 200 || this.status >= 300) return;
        try {
          if (this.responseType && this.responseType !== 'json' && this.responseType !== 'text') return;
          const payload = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
          rememberListFollowerCounts(payload,requestedAt);
          if (trackFollowing) receive(payload, info.owner, requestedAt);
        } catch { /* 页面可能返回非 JSON 错误内容。 */ }
      }, { once: true });
      return originalSend.apply(this, args);
    };
  }

  function visibleVerification(cell) {
    const icon=cell.querySelector('[data-testid="icon-verified"]');
    if(!icon)return {isBlueVerified:false};
    const style=getComputedStyle(icon);
    const colors=[style.color,style.fill,icon.style.color,icon.getAttribute('fill')];
    for(const stop of icon.querySelectorAll('stop'))colors.push(stop.getAttribute('stop-color'),stop.style.stopColor);
    const matches=pattern=>colors.some(color=>color && pattern.test(color));
    const label=icon.getAttribute('aria-label') || '';
    if(/(?:gold verified|verified organization|[黄金黃]色[认認][证證])/i.test(label)
      || matches(/^(?:rgb\((?:226,\s*183,\s*25|255,\s*184,\s*0|255,\s*212,\s*0|244,\s*196,\s*48)\)|#(?:e2b719|ffb800|ffd400|f4c430|ffdb6a|f4e72a))$/i))
      return {isBlueVerified:false,verifiedType:'Business'};
    if(/(?:gr[ae]y verified|verified government|灰色[认認][证證])/i.test(label)
      || matches(/^(?:rgb\((?:130,\s*154,\s*171|136,\s*153,\s*166)\)|#(?:829aab|8899a6))$/i))
      return {isBlueVerified:false,verifiedType:'Government'};
    return matches(/^(?:rgb\(29,\s*155,\s*240\)|#1d9bf0)$/i)?{isBlueVerified:true}:{};
  }

  // 保留旧版蓝 V 毫秒时间戳，其他认证类型带前缀保存。
  const profileBluePrefix='local.x.follow-check.profile-blue.v1:';
  const profileBlueKey=(account,handle)=>profileBluePrefix+account+'/'+handle.toLowerCase();
  let lastProfileBadge='';
  function observeProfileBadge() {
    const account=ownHandle(), handle=profileHandle(location.href).toLowerCase();
    const route=account+'/'+handle;
    if(!account || !handle){lastProfileBadge='';return;}
    if(lastProfileBadge===route)return;
    const handlePattern=new RegExp('@'+handle+'(?![A-Za-z0-9_])','i');
    const name=Array.from(document.querySelectorAll('[data-testid="UserName"]'))
      .find(node=>handlePattern.test(node.textContent) && badgeKind(visibleVerification(node)));
    if(!name)return;
    const verification=visibleVerification(name),at=Date.now();
    lastProfileBadge=route;
    observeVerification(handle,verification,at);
    stateStore.set(profileBlueKey(account,handle),(verification.verifiedType?verification.verifiedType+':':'')+at).then(saved=>{if(!saved)lastProfileBadge='';});
    scheduleRender();
  }
  function withProfileVerification(account,user) {
    const stored=stateStore.get(profileBlueKey(account,user.handle)) || '';
    const [type,stamp]=stored.split(':');
    const verifiedAt=Number(stamp || type) || 0;
    if(verifiedAt<=(user.verificationCheckedAt || user.relationshipCheckedAt || 0))return user;
    const verifiedType=type==='Business' || type==='Government' ? type : undefined;
    return {...user,verifiedType,isBlueVerified:!verifiedType,verificationCheckedAt:verifiedAt};
  }

  function scanVisible() {
    if(directScanController || scanRestore)return;
    if (!owner || validPage() !== owner) return;
    const main = document.querySelector('[data-testid="primaryColumn"]');
    if (!main) return;
    for (const cell of main.querySelectorAll('[data-testid="UserCell"]')) {
      // 排除推荐用户和待批准关注请求。
      if (!cell.querySelector('[data-testid$="-unfollow"]')) continue;
      const links = [...cell.querySelectorAll('a[href]')];
      const link = links.find(item => {
        const handle = profileHandle(item.href);
        return handle && item.textContent.trim().toLowerCase() === `@${handle.toLowerCase()}`;
      });
      if (!link) continue;
      const handle = profileHandle(link.href);
      const nameLink = links.find(item => profileHandle(item.href).toLowerCase() === handle.toLowerCase()
        && item.textContent.trim() && !item.textContent.trim().startsWith('@'));
      const verification=visibleVerification(cell);
      const checkedAt=badgeKind(verification)?Date.now():undefined;
      if(checkedAt)observeVerification(handle,verification,checkedAt);
      putRecord({
        handle, name: nameLink?.textContent.trim() || handle, following: true,
        followedBy: cell.querySelector('[data-testid="userFollowIndicator"]') ? true : undefined,
        ...verification,verificationCheckedAt:checkedAt,
        source: 'dom',
      });
    }
    scheduleRender();
  }

  function accountWarning(user) {
    const type = user.profileInterstitialType;
    if (type === 'fake_account') return '账号异常';
    if (type === 'suspended') return '账号已封禁';
    return typeof type === 'string' && type ? `账号访问警告（${type}）` : '';
  }

  function label(user) {
    if(user.fromWhitelist)return '白名单';
    if (user.followedBy === true) return '已回关';
    const warning = accountWarning(user);
    if (warning) return warning;
    if (user.lostFollower) return '曾关注你，当前未回关';
    return user.followedBy === false ? '已确认未回关' : '页面未显示回关状态';
  }

  function candidates() {
    const account=owner || ownHandle();
    return [...records.values()].filter(u=>u.following && (u.followedBy!==true || u.isBlueVerified===false)).map(user=>withProfileVerification(account,user))
      .filter(user => user.following && (user.followedBy !== true || user.isBlueVerified === false) && !actions?.isExcluded(user.handle) && !wasResolved(account, user))
      .map(user => followerHistory.annotate(owner || validPage(), user));
  }

  function csvCell(value) {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  }

  function makeCSV(users) {
    if(users[0]?.fromWhitelist){
      return '\uFEFF'+[['账号','昵称','主页','粉丝数','首次检测时间（本机时区）'],...users.map(user=>[
        '@'+user.handle,user.name,'https://x.com/'+user.handle,user.followersCount??'',formatFirstSeen(user.firstSeenAt)
      ])].map(row=>row.map(csvCell).join(',')).join('\r\n');
    }
    return '\uFEFF' + [['账号', '昵称', '主页', '判定', '数据来源', '首次检测时间（本机时区）', '曾关注你', '发现回关关系变化时间（本机时区）', '账号警告类型'], ...users.map(user => [
      `@${user.handle}`, user.name, `https://x.com/${user.handle}`, label(user),
      user.source === 'api' ? '页面接口' : '页面标记',
      formatFirstSeen(user.firstSeenAt),
      user.previouslyFollowedYou ? '是' : '未记录',
      user.followerLostAt ? formatFirstSeen(user.followerLostAt) : '',
      user.profileInterstitialType ?? '未取得',
    ])].map(row => row.map(csvCell).join(',')).join('\r\n');
  }

  function visibleCandidates(source = candidates()) {
    const query = search.value.trim().toLowerCase().replace(/^@/,'');
    if(filter.value==='whitelist')return actions?.whiteRows(query) || [];
    const urged = ['urged','not-urged'].includes(filter.value) ? actions?.getUrgedHandles() : null;
    return sortByFirstSeen(source.filter(user => (user.followedBy !== true || filter.value === 'non-blue')
      && (filter.value !== 'confirmed' || user.followedBy === false && !accountWarning(user))
      && (filter.value !== 'unknown' || (user.followedBy!==false && !accountWarning(user)))
      && (filter.value !== 'abnormal' || !!accountWarning(user))
      && (filter.value !== 'blue' || user.isBlueVerified === true)
      && (filter.value !== 'non-blue' || user.isBlueVerified === false)
      && (filter.value !== 'urged' || urged?.has(user.handle.toLowerCase()) === true)
      && (filter.value !== 'not-urged' || urged?.has(user.handle.toLowerCase()) === false)
      && `${user.handle} ${user.name}`.toLowerCase().includes(query)), user => firstSeen.get(owner || validPage(), user.handle, user.firstSeenAt));
  }

  function sortByFirstSeen(users, getTime = user => user.firstSeenAt, isLost = user => user.lostFollower === true) {
    const timestamp = user => {
      const value = Date.parse(getTime(user));
      return Number.isFinite(value) ? value : Infinity;
    };
    const times=new Map(users.map(u=>[u,timestamp(u)]));
    return [...users].sort((a, b) => {
      const priority = Number(!!isLost(b)) - Number(!!isLost(a));
      if (priority) return priority;
      const left = times.get(a), right = times.get(b);
      return left === right ? 0 : left < right ? -1 : 1;
    });
  }

  function scheduleRender() {
    if (!root || renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer=null;
      // 后台资料更新不能在用户点选菜单时移除整行。
      const menu=results?.querySelector('.more[aria-expanded="true"] + .xa-menu');
      if(menu){menu.addEventListener('toggle',scheduleRender,{once:true});return;}
      render();
    },200);
  }

  function render() {
    const users = candidates();
    const mutual = users.filter(user => user.followedBy === true).length;
    const abnormal = users.filter(user => user.followedBy !== true && accountWarning(user)).length;
    const confirmed = users.filter(user => user.followedBy === false && !accountWarning(user)).length;
    const actor=owner||ownHandle();
    if(heading.dataset.actor!==(actor||'')){
      heading.dataset.actor=actor||'';heading.textContent='𝕏 助手';
      const accountTitle=document.createElement('span');accountTitle.textContent=actor?'@'+actor:'';accountTitle.title=accountTitle.textContent;heading.append(accountTitle);
    }
    status.title=`${message}\n已记录 ${records.size+savedScanOffset} 人 · 确认未回关 ${confirmed} · 已回关非蓝 V ${mutual} · 账号异常 ${abnormal} · 未显示回关状态 ${users.length-confirmed-abnormal-mutual}`;
    root.querySelector('#following-message').textContent=['已恢复上次扫描结果，可继续扫描。','请打开自己的“正在关注”页面。'].includes(message)?'':message;
    const counts=root.querySelector('#following-count');
    const nonBlue=users.filter(u=>u.isBlueVerified===false).length;
    const badge=root.querySelector('[data-assistant-view="following"]');
    badge.dataset.n=String(users.length-mutual);
    counts.replaceChildren();
    const inWhite=filter.value==='whitelist';
    const whiteCount=actions?.whiteItems().length || 0;
    for(const [key,label,n] of [['all','全部',users.length-mutual],['confirmed','未回关',confirmed],['non-blue','非蓝V',nonBlue],['abnormal','异常',abnormal],['unknown','未知',users.length-confirmed-abnormal-mutual],['whitelist','白名单',whiteCount]]){
      const button=document.createElement('button');button.textContent=label;if(key==='unknown'&&!n&&filter.value!==key)continue;
      button.dataset.filter=key;
      button.setAttribute('aria-pressed',String(filter.value===key));
      if(key==='abnormal'&&n)button.className='warn';
      const value=document.createElement('b');value.textContent=n.toLocaleString();button.prepend(value);
      button.title=key==='all'?'显示全部候选':key==='non-blue'?'非蓝 V，含已回关用户':key==='unknown'?'未显示回关状态':label;
      button.onclick=()=>{filter.value=key;search.value='';results.scrollTop=0;render();};counts.append(button);
    }
    const progress=root.querySelector('#following-progress');
    const account=owner || validPage();
    const scanned=scanSession?.account===account?scanSession.seen.size:records.size+savedScanOffset;
    const total=getFollowingTotal(account);
    root.querySelector('#white-order').hidden=!inWhite || running;
    search.placeholder=inWhite?'搜索白名单':'搜索账号';
    progress.hidden=(inWhite && !running) || !account || (!scanSession && !scanned);
    const bar=progress.querySelector('progress');
    bar.hidden=total===0;
    if(total>0){bar.max=total;bar.value=Math.min(scanned,total);}
    else bar.removeAttribute('value');
    const caption=progress.querySelector('span'), value=document.createElement('span');
    value.className='scan-value';
    const prefix=document.createElement('span');prefix.className='scan-prefix';prefix.textContent='已扫描';
    value.textContent=scanned.toLocaleString()+(total===undefined?' 人':' / '+total.toLocaleString());
    caption.replaceChildren(prefix,value);
    progress.title='已扫描 '+value.textContent+(total===undefined?' · 总数未知':scanned>total?' · 含历史记录':'');
    if(total>0 && scanned<=total){
      const pct=document.createElement('i');pct.textContent=Math.floor(scanned/total*100)+'%';
      caption.append(pct);
    }
    startButton.disabled = running;
    startButton.querySelector('span').textContent=scanned?'继续扫描':'开始扫描';
    stopButton.disabled = !running;
    results.replaceChildren();
    if(root.querySelector('.body').hidden || assistantView!=='following') {persistScanResults();return;}
    const shown = visibleCandidates(users);
    renderFollowingPage(shown);
    persistScanResults();
  }
  function renderFollowingPage(shown){
    const pageSize=50, pages=Math.max(1,Math.ceil(shown.length/pageSize));
    const inWhite=filter.value==='whitelist';
    const sort=inWhite?root.querySelector('#white-sort').value:'';
    const key=JSON.stringify([owner || ownHandle(),filter.value,search.value,sort]);
    results.dataset.list=inWhite?'whitelist':'candidates';
    results.dataset.actor=owner || ownHandle();
    results.setAttribute('aria-label',inWhite?'白名单':'关注候选名单');
    const pager=root.querySelector('#xa-pages');
    pager.rows=shown;
    results.replaceChildren();
    if(pager.key!==key){pager.key=key;pager.page=1;results.scrollTop=0;}
    pager.page=Math.max(1,Math.min(pager.page,pages));
    pager.hidden=pages===1;
    pager.firstElementChild.disabled=pager.page===1;
    pager.lastElementChild.disabled=pager.page===pages;
    pager.children[1].textContent=pager.page+' / '+pages;
    root.querySelector('#xa-total').textContent=shown.length.toLocaleString()+' 人';
    const start=(pager.page-1)*pageSize;
    const slice=shown.slice(start,start+pageSize);
    results.pageUsers=slice;
    for (const user of slice) {
      const item = document.createElement('li');
      item.classList.toggle('mutual-follow', user.followedBy===true);
      item.classList.toggle('lost-follower', !!user.lostFollower);
      item.classList.toggle('abnormal-account', !!accountWarning(user));
      const link = document.createElement('a');
      link.href = `https://x.com/${user.handle}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const identity=document.createElement('span');identity.className='xa-identity';
      const nickname=document.createElement('span');nickname.className='xa-name';nickname.textContent=user.name||user.handle;
      identity.append(nickname);
      const badge=badgeKind(user);
      if(badge)identity.append(createVerifiedBadge(badge));
      const idLabel=document.createElement('span');idLabel.className='xa-id';idLabel.textContent=' @'+user.handle;identity.append(idLabel);
      link.append(identity);addFace(link,user.handle,user.name);link.title=(user.name||'')+' @'+user.handle;
      const count=inWhite?user.followersCount:followerCounts.get(user.handle.toLowerCase()) ?? user.followersCount;
      if(validFollowers(count)||inWhite){
        const fans=document.createElement('span');fans.className='xa-fans';
        fans.textContent='粉丝 '+(validFollowers(count)?(count>=10000?followerCompact.format(count):followerCountFormat.format(count)):'—');
        fans.title=validFollowers(count)?'粉丝 '+followerCountFormat.format(count):'暂无粉丝数，浏览该账号主页或再次扫描时可补齐';
        identity.append(fans);
      }
      const note = document.createElement('small');
      note.textContent = `${label(user)} · 首次检测 ${formatFirstSeen(user.firstSeenAt)}`;
      note.title = `${note.textContent}\n脚本首次检测到该账号的时间，不是实际关注时间`;
      item.append(link, note);
      results.append(item);
    }
    actions?.decorate();
    if (!shown.length) {
      const item = document.createElement('li');
      if(inWhite)item.append(search.value.trim()?emptyPanel('search','没找到匹配的白名单账号','换个昵称或账号试试'):emptyPanel('whitelist','白名单为空','在候选名单中点击「···」选择「加入白名单」'));
      else item.append(records.size?emptyPanel('search','当前筛选没有结果','试试其他筛选条件或搜索词'):emptyPanel('following','还没有扫描记录',validPage()?'点击「开始扫描」检查回关状态':'打开自己的「正在关注」页面后开始扫描'));
      results.append(item);
    }
  }

  function createVerifiedBadge(kind) {
    const [label,color]=kind==='gold'?['黄V认证','#e2ac0d']:kind==='grey'?['灰V认证','#829aab']:['蓝V认证','#1d9bf0'];
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label',label);
    svg.setAttribute('data-x-'+kind+'-badge','true');
    svg.setAttribute('width', '16');svg.setAttribute('height', '16');
    svg.style.cssText = 'vertical-align:-3px;margin-left:4px;flex-shrink:0';
    const shape = document.createElementNS(ns, 'path');
    shape.setAttribute('fill',color);
    shape.setAttribute('d', 'M22.5 12l-2.4-2.8.3-3.7-3.6-.8-1.9-3.2L12 3.1 9.1 1.5 7.2 4.7l-3.6.8.3 3.7L1.5 12l2.4 2.8-.3 3.7 3.6.8 1.9 3.2 2.9-1.6 2.9 1.6 1.9-3.2 3.6-.8-.3-3.7z');
    const check = document.createElementNS(ns, 'path');
    check.setAttribute('d', 'M7.5 12l3 3 6-6');
    check.setAttribute('fill', 'none');check.setAttribute('stroke', '#fff');
    check.setAttribute('stroke-width', '2.2');check.setAttribute('stroke-linecap', 'round');check.setAttribute('stroke-linejoin', 'round');
    svg.append(shape, check);
    return svg;
  }

  function stop(text = '已暂停，可以继续扫描。当前结果仅包含已加载用户。') {
    directScanController?.abort();
    running = false;
    runId++;
    message = text;
    persistScanResults();
    savedResults.flush();
    const stoppedRun=runId;
    savedResults.wait().then(saved=>{
      if(runId!==stoppedRun)return;
      if(!saved)message += ' 持久保存失败，重新打开后可能回退。';
      else if(message===text && owner && records.size)message += ' 扫描进度已保存。';
      scheduleRender();
    });
    scheduleRender();
  }

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function finishScan() {
    let removed = 0;
    const complete = scanSession?.account === owner && scanSession.fromTop && validPage() === owner;
    if (complete) {
      for (const key of records.keys()) {
        if (!scanSession.seen.has(key)) {records.delete(key);removed++;}
      }
      savedScanOffset = 0;
      resultsDirty = true;
      persistScanResults(true);savedResults.flush();
    }
    scanSession = null;
    apiRecords.delete(owner);apiCoverage.delete(owner);pageLoads.delete(owner);
    stop(complete ? `扫描已结束，已清除本轮未扫描到的 ${removed} 个账号。`
      : '扫描已结束。本轮未从顶部开始，保留未扫描到的历史账号；可点击“重新扫描”完整核对。');
  }

  function scanPlan(height, apiReady, loading) {
    return {
      delay: loading ? 1200 : 850,
      jump: apiReady && !loading,
      step: Math.max(240, Math.floor(height * 0.9)),
    };
  }

  function installManualScrollPause(pause, panel) {
    const insidePanel = event => event.composedPath().includes(panel);
    window.addEventListener('wheel', event => {
      if (event.deltaY < 0 && !insidePanel(event)) pause();
    }, { passive: true, capture: true });
    window.addEventListener('keydown', event => {
      if (insidePanel(event) || event.target.closest?.('input,textarea,select,[contenteditable="true"]')) return;
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) pause();
    }, true);
    let touchY = null;
    window.addEventListener('touchstart', event => {
      touchY = insidePanel(event) ? null : event.touches[0]?.clientY ?? null;
    }, { passive: true, capture: true });
    window.addEventListener('touchmove', event => {
      const nextY = event.touches[0]?.clientY;
      if (touchY !== null && nextY > touchY + 8) { pause(); touchY = null; }
    }, { passive: true, capture: true });
    window.addEventListener('pointerdown', event => {
      // 拖动右侧滚动条时，也把页面控制权交还用户。
      if (!insidePanel(event) && event.button === 0 && event.clientX >= document.documentElement.clientWidth) pause();
    }, { passive: true, capture: true });
  }

  async function scanFollowingDirect(account,token,template) {
    const controller=new AbortController();
    directScanController=controller;
    try {
      while(running && token===runId && !controller.signal.aborted) {
        if(validPage()!==account){stop('已离开关注列表，扫描已暂停。');return;}
        const url=new URL(template.url);
        const variables={...template.variables};
        delete variables.cursor;
        if(scanSession.cursor)variables.cursor=scanSession.cursor;
        url.searchParams.set('variables',JSON.stringify(variables));
        const requestedAt=Date.now();
        const timeout=setTimeout(()=>controller.abort(),20000);
        let payload;
        try {
          const response=await fetchDirectFollowing(url,template.headers,controller.signal);
          if(!response.ok)throw new Error(response.status===429?'X 请求受限':`关注列表请求失败（${response.status}）`);
          payload=await response.json();
        } finally {clearTimeout(timeout);}
        if(token!==runId || validPage()!==account || controller.signal.aborted)return;
        const user=payload?.data?.user?.result;
        if(user?.rest_id && user.rest_id!==template.variables.userId)throw new Error('关注列表账号不匹配');
        const instructions=(user?.timeline?.timeline || user?.timeline_v2?.timeline)?.instructions;
        if(payload?.errors?.length || !Array.isArray(instructions))throw new Error('未返回可识别的关注列表');
        const entries=instructions.flatMap(item=>item.entries || (item.entry?[item.entry]:[]));
        const bottom=entries.find(entry=>entry.content?.cursorType==='Bottom')?.content?.value;
        receive(payload,account,requestedAt,true);
        if(!bottom || instructions.some(item=>item.type==='TimelineTerminateTimeline' && item.direction==='Bottom')) {
          if(!extractUsers(payload).length && !scanSession.seen.size && followingTotals.get(account)!==0)
            throw new Error('未能确认关注列表为空');
          finishScan();return;
        }
        if(scanSession.cursors.has(bottom))throw new Error('分页游标重复');
        scanSession.cursors.add(bottom);scanSession.cursor=bottom;
        message='后台逐页扫描中，可随时暂停。';scheduleRender();
        await sleep(300);
      }
    } catch(error) {
      if(token===runId)stop(`${error.name==='AbortError'?'关注列表请求超时':error.message}，已暂停并保留扫描结果。`);
    } finally {
      if(directScanController===controller)directScanController=null;
    }
  }

  const fetchDirectFollowing=(url,headers,signal)=>nativeFollowingFetch(url,{headers,signal,credentials:'same-origin',cache:'no-store'});
  let nativeFollowingFetch;
  async function start() {
    if (running) return;
    restoreScanResults();
    const startingRun=runId;
    if(scanRestore)await scanRestore;
    if(running || runId!==startingRun)return;
    const pageOwner = validPage();
    if (!pageOwner) {
      message = '请打开当前登录账号自己的“正在关注”页面；暂时无法确认账号时请等待页面加载。';
      render(); return;
    }
    if (owner !== pageOwner) {
      owner = pageOwner;
      records.clear();
      for (const user of apiRecords.get(owner)?.values() || []) putRecord(user);
      if(!followingRequests.has(pageOwner))window.scrollTo({ top: 0, behavior: 'instant' });
    }
    resultsDirty = true;
    if (scanSession?.account !== pageOwner) {
      scanSession = {account:pageOwner, seen:new Set(apiRecords.get(pageOwner)?.keys() || []),
        fromTop:(document.scrollingElement?.scrollTop || window.scrollY || 0) <= 12};
    }
    running = true;
    const token = ++runId;
    message = '扫描中：正在记录已加载用户，可随时暂停。';
    render();
    const template=followingRequests.get(pageOwner);
    if(template) {
      if(!scanSession.cursors)scanSession={account:pageOwner,seen:new Set(),fromTop:true,cursors:new Set()};
      return scanFollowingDirect(pageOwner,token,template);
    }
    let bottomMark = null;
    try {
      while (running && token === runId) {
        if (validPage() !== owner) { stop('已离开自己的关注列表，扫描已暂停。'); break; }
        if (document.hidden) {
          message = '页面位于后台，等待切回此标签页后继续。';
          scheduleRender(); await sleep(1000); continue;
        }
        const feedback = [...document.querySelectorAll('[role="alert"], [data-testid="toast"]')]
          .map(el => el.textContent).join('\n');
        if (/rate.?limit|too many requests|速率限制|速度限制|请求过于频繁/i.test(feedback)) {
          stop('X 提示请求受限，已暂停。当前结果可能不完整。'); break;
        }
        scanVisible();
        const scrolling = document.scrollingElement;
        const bottom = scrolling && scrolling.scrollTop + window.innerHeight >= scrolling.scrollHeight - 12;
        const loading = document.querySelector('[data-testid="primaryColumn"] [role="progressbar"]');
        const progress = pageProgress(owner);
        if (progress.ended) { finishScan(); break; }
        if (bottom && !loading && !progress.pending) {
          if (bottomMark && bottomMark.revision === progress.revision && bottomMark.height === scrolling.scrollHeight) {
            finishScan(); break;
          }
          bottomMark = {revision:progress.revision, height:scrolling.scrollHeight};
        } else {
          bottomMark = null;
        }
        const plan = scanPlan(window.innerHeight, apiCoverage.has(owner), loading);
        message = bottom && !loading ? '已到当前列表底部，检查下一页…'
          : loading ? '等待 X 加载下一批用户…'
          : plan.jump ? '快速扫描：已读取整批关系数据，正在加载下一批。'
            : '扫描中：名单仅覆盖已加载用户。';
        scheduleRender();
        const revision=progress.revision;
        if (!loading && !bottom && !progress.pending) {
          if (plan.jump && scrolling) window.scrollTo({ top: scrolling.scrollHeight, behavior: 'instant' });
          else window.scrollBy({ top: plan.step, behavior: 'instant' });
        }
        await new Promise(resolve=>{
          const finish=()=>{
            clearTimeout(timer);
            if(progress.wake===wake)delete progress.wake;
            resolve();
          };
          const wake=()=>{
            if(progress.revision===revision || !apiCoverage.has(owner))return;
            clearTimeout(timer);
            timer=setTimeout(finish,60);
          };
          let timer=setTimeout(finish,plan.delay + Math.random() * 200);
          progress.wake=wake;
          if(!progress.pending)wake();
        });
      }
    } catch (error) {
      stop(`扫描中断：${error.message}。可导出已有结果。`);
    }
  }

  function restartScan() {
    restoreScanResults();
    const account = validPage();
    if (!account) {
      message = '请打开当前登录账号自己的“正在关注”页面，再从顶部增量扫描。';
      render();return;
    }
    stop('已保留历史结果，正在从顶部增量扫描。');
    // 扫描期间保留历史账号，完整结束后再清除本轮未扫描到的人。
    scanSession = null;
    apiRecords.delete(account);apiCoverage.delete(account);pageLoads.delete(account);
    if(!followingRequests.has(account))window.scrollTo({top:0,behavior:'instant'});
    return start();
  }

  function installPanelVisibility(panelRoot) {
    if (panelRoot.__xFollowVisibility) return panelRoot.__xFollowVisibility;
    const body = panelRoot.querySelector('.body');
    const button = panelRoot.querySelector('#minimize');
    function setCollapsed(collapsed) {
      if(body.hidden===collapsed && button.getAttribute('aria-expanded')===String(!collapsed))return;
      if (!collapsed) setAssistantView(followingOwner(location.pathname) ? 'following' : 'replies');
      else closePanelMenus();
      body.hidden = collapsed;
      button.innerHTML = panelIcon(collapsed ? 'expand' : 'minus');
      button.title = collapsed ? '展开面板' : '收起面板';button.setAttribute('aria-label',button.title);
      button.setAttribute('aria-expanded', String(!collapsed));
      render();replyStatistics?.paint();
    }
    // 只在文档初始化时根据路径设置默认状态，站内导航保留用户选择。
    button.onclick = () => setCollapsed(!body.hidden);
    setCollapsed(!followingOwner(location.pathname));
    panelRoot.__xFollowVisibility = { setCollapsed };
    return panelRoot.__xFollowVisibility;
  }

  // Panel icons are inline so both themes work with no network or font dependency.
  function panelIcon(name,size=17) {
    const paths={
      following:'M15 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2 M8.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M16 3.5a4 4 0 0 1 0 7.2 M17 14a5 5 0 0 1 5 5v2',
      replies:'M21 11.5a9 9 0 0 1-9 9 10 10 0 0 1-4-.8L3 21l1.3-5a9 9 0 1 1 16.7-4.5Z M8 10h8 M8 14h5',
      whitelist:'M12 2 3.5 5.5V11q0 7 8.5 11 8.5-4 8.5-11V5.5Z M8.5 11.7l2.4 2.4 4.8-5',
      timeline:'M3 6h3m5 0h10M3 18h10m5 0h3 M6 6a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0 M13 18a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0 M3 12h8m5 0h5 M11 12a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0',
      minus:'M5 12h14',expand:'M6 18 18 6M7 6h11v11',
      density:'M4 5h16 M4 12h16 M4 19h16',
      play:'M6 4v16l13-8Z',pause:'M8 5v14 M16 5v14',stop:'M6 6h12v12H6Z',
      search:'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M16 16l5 5',
      reset:'M3 4v6h6 M3.5 10a9 9 0 1 1 1.6 7',
      down:'m6 9 6 6 6-6',download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
      more:'M5 12h.2 M12 12h.2 M19 12h.2',filter:'M3 5h18l-7 8v6l-4 2v-8Z',
      plus:'M12 4v16 M4 12h16', info:'M12 21a9 9 0 1 0 0-18 9 9 0 1 0 0 18 M12 11v5 M12 7.5v.1',
      clock:'M12 21a9 9 0 1 0 0-18 9 9 0 1 0 0 18 M12 7v5l3 2',
      close:'M6 6l12 12M18 6 6 18',arrow:'M4 12h16m-6-6 6 6-6 6',
      list:'M9 6h12M9 12h12M9 18h12M3 6h.5M3 12h.5M3 18h.5',
      trend:'M4 16l5-5 4 4 7-9 M13 6h7v7'
    };
    return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name==='more'?3.6:1.8}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
  }

  function closePanelMenus(){
    root?.querySelectorAll(':popover-open').forEach(menu=>menu.hidePopover());
  }

  function attachMenu(trigger,menu){
    menu.popover='auto';menu.classList.add('xa-menu');
    trigger.setAttribute('aria-expanded','false');
    trigger.setAttribute('aria-haspopup','dialog');
    menu.setAttribute('role','dialog');
    menu.setAttribute('aria-label',trigger.getAttribute('aria-label')||trigger.title);
    const show=(event)=>{
      if(menu.matches(':popover-open')){menu.hidePopover();return;}
      const rect=trigger.getBoundingClientRect();
      menu.listScrollTop=trigger.closest('#results')?.scrollTop;
      menu.showPopover();
      const about=trigger.id==='xa-about',rail=about && getComputedStyle(trigger.parentElement).flexDirection==='column';
      const x=about?(rail?rect.right+10:rect.right-menu.offsetWidth):event?.clientX||rect.right-menu.offsetWidth;
      const y=about?(rail?rect.bottom-menu.offsetHeight:rect.bottom+6):event?.clientY||rect.bottom+5;
      menu.style.left=Math.max(5,Math.min(x,innerWidth-menu.offsetWidth-5))+'px';
      menu.style.top=Math.max(5,Math.min(y+menu.offsetHeight>innerHeight-5?rect.top-menu.offsetHeight-5:y,innerHeight-menu.offsetHeight-5))+'px';
      trigger.setAttribute('aria-expanded','true');
      menu.tabIndex=-1;menu.focus({preventScroll:true});
    };
    let wasOpen=false;
    trigger.onpointerdown=()=>{wasOpen=menu.matches(':popover-open');};
    trigger.onclick=e=>{
      if(!wasOpen||e.detail===0)show();
      else if(menu.matches(':popover-open'))menu.hidePopover();
      wasOpen=false;
    };
    menu.ontoggle=()=>trigger.setAttribute('aria-expanded',String(menu.matches(':popover-open')));
    menu.onclick=e=>{if(e.target.closest('button:enabled'))menu.hidePopover();};
    menu.onkeydown=e=>{if(e.key==='Escape'){menu.hidePopover();trigger.focus();e.preventDefault();}};
    return show;
  }

  function emptyPanel(icon,label,tip=''){
    const box=document.createElement('div');box.className='xa-empty';
    box.innerHTML=panelIcon(icon,28);
    const title=document.createElement('b');title.textContent=label;box.append(title);
    if(tip){const note=document.createElement('span');note.textContent=tip;box.append(note);}
    return box;
  }

  function installPanelUiLayout(panelRoot) {
    const section=panelRoot.querySelector('section'), density=panelRoot.querySelector('#xa-density');
    const key='x-assistant.dense.v1';
    function apply(on){
      section.classList.toggle('dense',on);
      density.setAttribute('aria-pressed',String(on));
      density.title=on?'切换为标准行距':'切换为紧凑行距';
      density.setAttribute('aria-label',density.title);
    }
    apply(localStorage.getItem(key)==='on');
    density.onclick=()=>{apply(!section.classList.contains('dense'));localStorage.setItem(key,section.classList.contains('dense')?'on':'off');};
    window.addEventListener('storage',e=>{if(e.key===key)apply(e.newValue==='on');});
    panelRoot.addEventListener('keydown',e=>{
      if(e.target.closest('input,select,button,summary,[popover]'))e.stopPropagation();
    });
    panelRoot.querySelector('.assistant-tabs [role=tablist]').addEventListener('keydown',e=>{
      const tabs=[...panelRoot.querySelectorAll('[data-assistant-view]')];
      const offset={ArrowUp:-1,ArrowLeft:-1,ArrowRight:1,ArrowDown:1}[e.key];
      if(!offset)return;
      e.preventDefault();
      const next=tabs[(tabs.indexOf(e.target)+offset+tabs.length)%tabs.length];
      next.focus();setAssistantView(next.dataset.assistantView);
    });
    panelRoot.addEventListener('scroll',event=>{
      // 滚动到按钮后才送达的旧事件不应关掉刚打开的菜单。
      if(event.target===results && results.querySelector('.xa-menu:popover-open')?.listScrollTop===results.scrollTop)return;
      closePanelMenus();
    },true);
  }

  function setAssistantView(view) {
    assistantView = ['following','replies','timeline'].includes(view)?view:'following';
    if (!root) return;
    closePanelMenus();
    root.querySelector('.body').dataset.view = assistantView;
    for (const button of root.querySelectorAll('[data-assistant-view]')) {
      const selected=button.dataset.assistantView===assistantView;
      button.setAttribute('aria-selected',String(selected));button.tabIndex=selected?0:-1;
    }
    for (const page of root.querySelectorAll('[data-page]')) page.hidden=page.dataset.page!==assistantView;
    root.__xFollowGeometry?.layout();
    render();replyStatistics?.paint();
  }

  function installPanelGeometry(panelRoot) {
    if (panelRoot.__xFollowGeometry) return panelRoot.__xFollowGeometry;
    const host = panelRoot.host, section = panelRoot.querySelector('section');
    const header = panelRoot.querySelector('header'), body = panelRoot.querySelector('.body');
    const key = 'local.x.follow-check.panel.v1';
    const minimum = {width:310, height:340};
    const state = {width:548, height:726, x:Math.max(8,innerWidth-570),y:Math.max(8,innerHeight-748)};
    try {
      const saved = JSON.parse(stateStore.get(key) || 'null');
      if (saved && ['width','height','x','y'].every(name => typeof saved[name] === 'number' && Number.isFinite(saved[name]))) Object.assign(state, saved, saved.layoutVersion===2?{}:{width:Math.max(490,saved.width),height:Math.max(700,saved.height)});
    } catch { /* 存储不可用时仍可拖动。 */ }
    const grip = document.createElement('div');
    grip.id = 'x-panel-resize';grip.title = '拖动调整大小';
    grip.setAttribute('aria-label', '拖动调整面板大小');
    section.append(grip);
    header.title = '拖动标题栏移动面板';
    let gesture = null;
    const clamp = (value, min, max) => Math.max(min, Math.min(value, Math.max(min, max)));
    const minimumWidth=()=>minimum.width;
    function layout() {
      const maxWidth = Math.max(1, innerWidth - 16), maxHeight = Math.max(1, innerHeight - 16);
      state.width = clamp(state.width, Math.min(gesture?.minWidth ?? minimumWidth(), maxWidth), maxWidth);
      state.height = clamp(state.height, Math.min(minimum.height, maxHeight), maxHeight);
      const visibleWidth = body.hidden ? Math.min(145, maxWidth) : state.width;
      const visibleHeight = body.hidden ? 45 : state.height;
      const left=body.hidden?'miniX':'x',top=body.hidden?'miniY':'y';
      state[left]=clamp(Number.isFinite(state[left])?state[left]:innerWidth-visibleWidth-20,8,innerWidth-visibleWidth-8);
      state[top]=clamp(Number.isFinite(state[top])?state[top]:innerHeight-visibleHeight-85,8,innerHeight-visibleHeight-8);
      Object.assign(host.style, {left:`${state[left]}px`,top:`${state[top]}px`,right:'auto',bottom:'auto'});
      section.style.width = `${visibleWidth}px`;
      section.style.height = body.hidden ? 'auto' : `${state.height}px`;
      grip.hidden = body.hidden;
    }
    function save() {
      try { stateStore.set(key,JSON.stringify({...state,layoutVersion:2})); } catch { /* 不阻止本次调整。 */ }
    }
    function begin(event, mode) {
      if (event.button !== 0 || (mode === 'move' && event.target.closest?.('button,a,input,select,textarea'))) return;
      event.preventDefault();event.stopPropagation();
      closePanelMenus();section.classList.add("xa-moving");
      gesture = {id:event.pointerId, mode, startX:event.clientX, startY:event.clientY, ...state, minWidth:minimumWidth(), titleHeight:body.hidden?header.getBoundingClientRect().height:0};
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* 窗口级监听可继续处理。 */ }
    }
    header.addEventListener('pointerdown', event => begin(event, 'move'));
    grip.addEventListener('pointerdown', event => begin(event, 'resize'));
    window.addEventListener('pointermove', event => {
      if (!gesture || event.pointerId !== gesture.id) return;
      event.preventDefault();
      const dx = event.clientX - gesture.startX, dy = event.clientY - gesture.startY;
      if (gesture.mode === 'move') {
        if(body.hidden){state.miniX=gesture.miniX+dx;state.miniY=gesture.miniY+dy;}
        else {state.x = gesture.x + dx;state.y = gesture.y + dy;}
      } else {
        state.width = clamp(gesture.width + dx, Math.min(gesture.minWidth, innerWidth - 16), innerWidth - state.x - 8);
        state.height = clamp(gesture.height + dy, Math.min(minimum.height, innerHeight - 16), innerHeight - state.y - 8);
      }
      layout();
    }, {passive:false});
    const end = event => {
      if (!gesture || event.pointerId !== gesture.id) return;
      gesture = null;section.classList.remove("xa-moving");layout();save();
    };
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('resize', layout);
    window.addEventListener('storage',event=>{
      if (event.key!==key || gesture) return;
      try {
        const saved=JSON.parse(stateStore.get(key) || 'null');
        if (saved && ['width','height','x','y'].every(name=>Number.isFinite(saved[name]))) {Object.assign(state,saved,saved.layoutVersion===2?{}:{width:Math.max(490,saved.width),height:Math.max(700,saved.height)});layout();}
      } catch {}
    });
    new MutationObserver(layout).observe(body, {attributes:true, attributeFilter:['hidden']});
    layout();
    panelRoot.__xFollowGeometry = {layout};
    return panelRoot.__xFollowGeometry;
  }

  function buildPanel() {
    const host = document.createElement('div');
    host.id = 'x-follow-check-panel';
    Object.assign(host.style, { position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483647' });
    document.body.append(host);
    root = host.attachShadow({ mode: 'open' });
    const skin=document.createElement('style');
    skin.id='x-panel-ui-layout';
    skin.textContent=`
      :host{all:initial;color-scheme:light}
      *{box-sizing:border-box;scrollbar-width:thin;scrollbar-color:var(--line) transparent}
      [hidden]{display:none!important}
      section{
        --bg:#fff;--ink:#1b2035;--muted:#657086;--line:#e5e8f1;--soft:#f6f7fb;
        --accent:#5945dd;--primary:#614be5;--tint:#efedff;--teal:#008471;--warn:#b35812;--danger:#cf405c;
        --rail:74px;--pad:18px;--face:36px;--space:11px;
        container:panel / size;display:flex;flex-direction:column;position:relative;
        width:548px;height:726px;max-height:calc(100vh - 16px);max-width:calc(100vw - 16px);
        font:13px/1.5 "Segoe UI","Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;
        font-variant-numeric:tabular-nums;isolation:isolate;
        color:var(--ink);background:var(--bg);border:1px solid color-mix(in srgb,var(--ink) 13%,transparent);
        overflow:hidden;border-radius:21px;box-shadow:0 18px 60px -10px #13173638,0 3px 12px #16183012;
      }
      section.night{
        color-scheme:dark;--bg:#171923;--ink:#f0f1fb;--muted:#abb1c8;--line:#343749;--soft:#222634;
        --accent:#b3a6ff;--primary:#6c55e4;--tint:#302c51;--teal:#5dd6bb;--warn:#ffc288;--danger:#ff91a8;
      }
      section.dense{--space:6px;--face:30px}
      h2,h3,h4,p,ol,ul{margin:0;padding:0}
      button,select,input{font:inherit;color:inherit;border:0;margin:0;padding:0;min-width:0;background:none}
      button,select,input[type=checkbox],summary{cursor:pointer}
      button,.primary{display:inline-flex;align-items:center;justify-content:center;gap:6px;line-height:1.3;white-space:nowrap;
        border-radius:9px;min-height:31px;padding:0 11px;font-weight:500;transition:color .14s,background .14s,box-shadow .14s}
      button:disabled,input:disabled{opacity:.46;cursor:default}
      button:enabled:hover{background:var(--tint);color:var(--accent)}
      svg{flex:none;display:block}
      a{color:inherit;text-decoration:none}
      a:hover{color:var(--accent)}
      :focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
      input::placeholder{color:var(--muted);opacity:.92}
      input[type=checkbox]{accent-color:var(--primary)}
      input[type=number]{width:51px;line-height:24px;border:1px solid var(--line);border-radius:6px;text-align:center;background:var(--soft);color:var(--ink);appearance:textfield}
      input::-webkit-inner-spin-button{appearance:none}
      .icon{width:31px;height:31px;flex:none;color:var(--muted);padding:0}
      .icon[aria-pressed=true],.icon[aria-expanded=true]{color:var(--accent);background:var(--tint)}
      .tool{border:1px solid var(--line);color:var(--ink);background:var(--bg)}
      .primary{background:var(--primary);box-shadow:0 2px 5px #402bba26;color:white;font-weight:600}
      .primary:is(:enabled,:any-link):hover{background:#5038d3;color:#fff}
      .primary:focus-visible{outline-color:#afa1ff}
      #x-panel-resize{position:absolute;right:4px;bottom:4px;width:18px;height:18px;cursor:nwse-resize;touch-action:none;z-index:3}
      #x-panel-resize:before{content:"";position:absolute;inset:0;pointer-events:none;
        background:repeating-linear-gradient(135deg,transparent 0 3px,var(--muted) 3px 4.5px);clip-path:polygon(100% 28%,100% 100%,28% 100%);opacity:.55}
      .xa-moving *{user-select:none;transition:none!important}
      header:before{content:"";position:absolute;z-index:-1;inset:0 auto auto 0;width:var(--rail);height:100cqh;
        background:radial-gradient(110px 185px at 5% 100%,#493a9a,transparent),linear-gradient(175deg,#27274c,#1c1d39 84%)}
      header{height:55px;display:flex;flex:none;align-items:center;gap:5px;cursor:move;touch-action:none;user-select:none;padding-right:14px;position:relative}
      header:after{content:"";position:absolute;bottom:0;right:0;left:var(--rail);height:1px;background:var(--line)}
      .xa-mark{width:var(--rail);display:grid;place-items:center;flex:none}
      h2{font-size:17px;font-weight:700;display:flex;gap:11px;align-items:center;min-width:0;white-space:nowrap;flex:1;margin:0 6px 0 calc(var(--pad) - 5px)}
      h2 span{font-weight:400;font-size:13px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      #minimize{margin-left:2px;color:var(--ink)}
      section:has(.body[hidden]){container-type:normal;border-radius:24px;background:linear-gradient(115deg,#39315c,#1c1d39);color:#fff;box-shadow:0 4px 16px #12153535}
      section:has(.body[hidden]) header:before,section:has(.body[hidden]) header:after,section:has(.body[hidden]) :is(#xa-density,h2 span){display:none}
      section:has(.body[hidden]) header{height:43px;padding:0 6px 0 10px;gap:6px}
      section:has(.body[hidden]) .xa-mark{width:25px}
      section:has(.body[hidden]) .xa-mark svg{width:25px}
      section:has(.body[hidden]) h2{font-size:14px;margin:0}
      section:has(.body[hidden]) #minimize{border-radius:50%;background:#ffffff20;color:white}
      section:has(.body[hidden]) #minimize:hover{background:#ffffff38}
      .body{display:grid;grid-template-columns:var(--rail) minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto;flex:auto;min-height:0}
      .assistant-tabs{display:flex;align-items:center;flex-direction:column;gap:9px;padding:12px 6px;grid-area:1/1/3/2;position:relative;isolation:isolate;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain}
      .assistant-tabs button{color:#c4c5de;font-weight:500;gap:6px;font-size:12px;flex-direction:column;padding:10px 0;width:100%;min-height:63px;border-radius:13px;flex:none}
      .assistant-tabs button:enabled:hover{background:#ffffff14;color:#fff}
      .assistant-tabs button[aria-selected=true],.assistant-tabs button[aria-selected=true]:enabled:hover{
        background:linear-gradient(145deg,#846efc,#6046e0);color:#fff;box-shadow:inset 0 1px 1px #ffffff47,0 4px 10px #140f414d;font-weight:600}
      .assistant-tabs button:focus-visible{outline-color:white}
      .xa-orbit{position:absolute;width:100%;bottom:0;color:#a6a3ff;opacity:.4;pointer-events:none;z-index:-1}
      .assistant-tabs [role=tablist]{display:contents}
      @container panel (width > 475px){
        .assistant-tabs #xa-about{margin-top:auto;min-height:34px;flex-direction:row;gap:4px;padding:0;color:#e4e4f8;background:#29274f;border:1px solid #ffffff24;border-radius:10px}
        .assistant-tabs #xa-about:is(:hover,[aria-expanded=true]){background:#48417c;color:white}
      }
      #xa-about-card{width:min(282px,calc(100vw - 16px));padding:16px;border-radius:16px;box-shadow:0 10px 36px #10133029}
      #xa-about-card .about-heading{display:flex;align-items:center;gap:10px;padding-bottom:14px;border-bottom:1px solid var(--line)}
      #xa-about-card .about-logo{display:grid;place-items:center;background:#2b2957;width:38px;height:38px;border-radius:11px;flex:none}
      .about-logo svg{width:30px;height:30px}
      .about-heading strong{font-size:16px;line-height:1.3}
      .about-heading small{font-size:11px;font-weight:600;margin-left:7px;background:var(--tint);color:var(--accent);border-radius:6px;padding:2px 6px;vertical-align:2px}
      .about-heading p{font-size:11px;color:var(--muted);margin-top:2px}
      #xa-about-card #xa-about-close{margin-left:auto;align-self:flex-start;justify-content:center;width:24px;min-height:24px;height:24px}
      .about-info{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;margin:14px 0 0;gap:13px 16px;font-size:13px}
      .about-info dt{color:var(--muted);font-size:12px}
      .about-info dd{margin:0;text-align:right;font-weight:600}
      .about-info a{display:inline-flex;gap:4px;align-items:center;font-weight:500;color:var(--accent);overflow-wrap:anywhere}
      .about-info a:hover{text-decoration:underline;text-underline-offset:3px}
      .about-info [aria-disabled]{font-size:12px;color:var(--muted);font-weight:400}
      .xa-page{grid-area:1/2;min-height:0;min-width:0;display:flex;flex-direction:column;overflow:auto;overscroll-behavior:contain;padding:0 var(--pad)}
      .xa-page>*,#reply-stats-view>*{flex-shrink:0}
      #reply-stats-view{display:flex;flex-direction:column;flex:1 0 auto;min-height:0}
      .buttons,.filters,.rs-range,.foot,.search,.select,.condition,.rs-range label{display:flex;align-items:center;gap:8px}
      .buttons{padding:15px 0 11px;flex-wrap:wrap;gap:7px;font-size:12px}
      h3{font-size:18px;line-height:1.4;letter-spacing:.1px;white-space:nowrap;flex:1}
      .buttons:has(#xa-follow-link:not([hidden])) #start,#start:disabled,#stop:disabled,#rs-stop:disabled,.buttons:has(#rs-stop:enabled) :is(#rs-start,#rs-outgoing),
      .buttons:has(#rs-profile-hint:not([hidden])) #rs-start{display:none}
      #following-progress,#status,#rs-message,.sub,.rs-range,#timeline-message{color:var(--muted);font-size:12px;line-height:1.6}

      progress{flex:1;min-width:30px;appearance:none;height:5px;overflow:hidden;border:none;border-radius:4px}
      progress::-webkit-progress-bar{background:var(--line)}
      progress::-webkit-progress-value{background:linear-gradient(90deg,#6b53ed,#9486ff);border-radius:5px}
      #status,#rs-message,.account-notice,#timeline-message{overflow-wrap:anywhere;max-height:68px;overflow:auto;margin-top:5px}
      #status:has(#following-message:empty),#rs-message:empty,.account-notice:empty,#timeline-message:empty{display:none}
      .account-notice{grid-area:2/2;padding:8px var(--pad);margin:0;background:var(--tint);color:var(--ink);font-size:12px}
      .body:is([data-view=replies],[data-view=timeline]) .account-notice{display:none}

      .filters{margin-bottom:8px;gap:10px}
      .search,.select{height:34px;min-width:0;position:relative;font-size:12px;color:var(--muted)}
      .search{flex:1;min-height:34px}
      .search input,.select select{width:100%;height:100%;border:1px solid var(--line);border-radius:9px;outline:none;color:var(--ink);padding:0 9px 0 33px;background:var(--bg)}
      .search input:focus,.select select:focus-visible,input[type=number]:focus-visible{border-color:var(--accent);box-shadow:0 0 0 2px var(--tint)}
      .search svg,.select svg{position:absolute;pointer-events:none;left:10px}
      .select svg:last-child{left:auto;right:9px}
      .select select{padding-right:27px;appearance:none}
      .select select:has(option:not(:first-child):checked){color:var(--accent);background:var(--tint)}
      .select option{background:var(--bg);color:var(--ink)}
      #results,#reply-stats-view>.rs-table{flex:1 1 0;overflow:auto;min-height:100px;overscroll-behavior:contain;scrollbar-gutter:auto}
      #reply-stats-view{flex:1 1 0}
      ol,ul{list-style:none}
      #results li{position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:3px 8px;padding:var(--space) 1px;border-bottom:1px solid var(--line)}
      #results li:last-child{border:none}
      #results li:hover,tbody tr:hover{background:color-mix(in srgb,var(--tint) 48%,transparent)}
      .xa-face{display:inline-grid;place-items:center;position:relative;width:var(--face);height:var(--face);flex:none;border-radius:50%;overflow:hidden;color:#5447c9;background:#e7e3ff;font-size:14px;font-weight:600;user-select:none}
      .xa-face:before{content:attr(data-initial)}
      .xa-face img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
      .xa-face[data-tint="1"]{background:#ffebd8;color:#a35823}
      .xa-face[data-tint="2"]{background:#d3f3ea;color:#187d6c}
      .xa-face[data-tint="3"]{background:#ffe1ea;color:#b6466a}
      .xa-face[data-tint="4"]{background:#dcEBff;color:#305ea5}
      .xa-face[data-tint="5"]{background:#f5e3ff;color:#9954a8}
      .night .xa-face{filter:brightness(.88)}
      #results a,#rs-summary a{display:flex;align-items:center;min-width:0;overflow:hidden;gap:10px;font-weight:600}
      .xa-identity,.xa-id,.xa-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .xa-id,.xa-fans{font-size:12px;color:var(--muted);font-weight:400}
      #results a{padding-left:calc(var(--face) + 10px);line-height:20px}
      #results .xa-face{position:absolute;left:1px;top:50%;transform:translateY(-50%)}
      #results .xa-identity{display:flex;align-items:center;flex:1}
      #results .xa-name{max-width:48%;flex-shrink:0}
      #results .xa-id{margin-left:5px}
      #results .xa-fans{margin-left:auto;padding-left:7px;font-size:11px;flex:none}
      #results small{padding-left:calc(var(--face) + 10px);font-size:11px;color:var(--muted);line-height:17px;display:flex;align-items:center;gap:7px;flex-wrap:wrap;grid-area:2/1}
      #results strong{font-size:11px;line-height:16px;font-weight:500;color:var(--muted)}
      #results strong:before{content:'·';margin-right:6px}
      #results .abnormal-account strong{color:var(--warn)}
      #results .lost-follower strong{color:var(--danger)}
      #results .mutual-follow strong{color:var(--teal)}
      .row-actions{grid-area:1/2/3/3;display:flex;align-items:center;gap:5px}
      .row-actions>button,.rs-mute{min-height:28px;font-size:12px;color:var(--muted)}
      .row-actions .icon{height:28px;width:28px}
      .row-actions .urge{width:34px;padding:0;background:var(--soft);border:1px solid var(--line)}
      .row-actions .is-urged{color:var(--accent);background:var(--tint);border-color:transparent}
      .row-actions .is-urged:before{content:'✓';margin-right:-5px}
      .xa-menu{position:fixed;inset:auto;max-height:calc(100vh - 10px);overflow:auto;min-width:146px;margin:0;padding:5px;border:1px solid var(--line);background:var(--bg);color:var(--ink);box-shadow:0 7px 32px #10133026;border-radius:13px;font:inherit}
      .xa-menu:focus{outline:0}
      .xa-menu b{display:block;padding:5px 10px;font-size:12px;font-weight:500;color:var(--muted)}
      .xa-menu button{width:100%;display:flex;justify-content:flex-start;gap:9px;font-size:13px;min-height:34px}
      .row-actions :is(.unfollow,.block-user){padding:0 7px;border:1px solid var(--line);border-radius:7px}
      .row-actions .unfollow:enabled{color:var(--ink)}
      .row-actions .block-user:enabled{color:var(--danger);background:color-mix(in srgb,var(--danger) 6%,var(--bg));border-color:color-mix(in srgb,var(--danger) 18%,var(--bg))}
      .row-actions :is(.unfollow,.block-user):enabled:hover{color:var(--danger);border-color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,var(--bg))}
      .row-actions .whitelist svg{color:var(--accent)}
      .row-actions .more{width:24px}
      #results{container:results / inline-size}
      @container results (max-width:495px) {
        #results li{gap:0 6px}
        .row-actions{grid-row:1;align-self:center;gap:4px}
        .row-actions :is(.unfollow,.block-user){padding:0 5px}
        #results small{grid-column:1/-1}
      }
      @container results (max-width:365px) {
        #results li{row-gap:3px}
        #results li>a{grid-column:1/-1}
        #results .xa-face{top:10px;transform:none}
        #results .xa-name{max-width:46%}
        #results .xa-id{font-size:11px}
        #results .xa-fans{font-size:11px}
        .row-actions{grid-row:3;grid-column:1/-1;justify-content:flex-end;gap:7px;margin-top:3px}
        .row-actions :is(.unfollow,.block-user){padding:0 10px}
      }
      .xa-empty{grid-column:1/-1;display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center;color:var(--muted);padding:clamp(14px,10cqh,85px) 10px;font-size:12px}
      .xa-empty svg{box-sizing:content-box;padding:12px;border-radius:18px;background:var(--tint);color:var(--accent);margin-bottom:6px}
      .xa-empty b{color:var(--ink);font-size:14px}
      #results[data-list=whitelist] strong{color:var(--accent)}
      .row-actions .white-remove{background:var(--soft);border:1px solid var(--line);border-radius:7px;padding:0 9px}
      .row-actions .white-remove:hover{color:var(--accent);background:var(--tint)}
      #results[data-list=whitelist] .unfollow:enabled{color:var(--danger)}
      #results[data-list=whitelist] .row-actions{gap:7px}
      #results[data-list=whitelist] .row-actions button{min-width:44px;padding:0 8px}
      @container results (max-width:365px){
        #results[data-list=whitelist] small{grid-column:1;padding-left:37px}
        #results[data-list=whitelist] .row-actions{grid-area:2/2;margin-top:0}
      }
      #white-order{max-width:34%}
      #white-order select{width:100%}
      .rs-mute{background:var(--soft);border:1px solid var(--line);border-radius:7px}
      .rs-mute:enabled:hover{color:var(--accent);background:var(--tint)}
      .rs-table{overscroll-behavior:contain;overflow:auto}
      table{width:100%;border-collapse:separate;border-spacing:0;font-size:12px}
      .rs-summary-table{table-layout:fixed;font-size:13px}
      th{position:sticky;top:0;z-index:1;background:var(--soft);font-size:12px;color:var(--muted);font-weight:500}
      td,th{padding:7px 9px;white-space:nowrap;text-align:left}
      td{border-bottom:1px solid var(--line)}
      .rs-summary-table th{padding:0;height:25px;background:var(--bg);border-bottom:1px solid var(--line)}
      .rs-summary-table th:first-child{padding-left:9px;border-radius:8px 0 0 8px}
      .rs-summary-table th:last-child{border-radius:0 8px 8px 0}
      .rs-summary-table :is(th,td):not(:first-child){text-align:center}
      .rs-summary-table th:nth-child(2),.rs-summary-table th:nth-child(3){width:15%}
      .rs-summary-table th:last-child{width:17%}
      .rs-summary-table th button{font-size:12px;text-align:center;font-weight:500;padding:0;min-height:25px;width:100%}
      th[aria-sort]:not([aria-sort=none]) button{color:var(--accent)}
      #rs-summary td{padding:calc(var(--space) - 3px) 4px}
      #rs-summary td:first-child{padding-left:2px}
      #rs-summary .xa-face{width:calc(var(--face) - 4px);height:calc(var(--face) - 4px);font-size:13px}
      #rs-summary .xa-id{display:block;font-size:11px;line-height:1.4}
      #rs-summary .xa-reply-name{display:flex;align-items:center;min-width:0;overflow:hidden}
      #rs-summary .xa-reply-name svg{width:15px;height:15px}
      #rs-summary td:has(.rs-mute:not([hidden])){display:flex;align-items:center;gap:4px}
      .rs-mute{margin-left:auto;flex:none;font-size:11px;padding:0 6px;min-height:25px}
      #rs-summary td:nth-child(2),#rs-summary td:nth-child(3){font-weight:600;position:relative;padding-bottom:calc(var(--space) + 3px)}
      #rs-summary td:nth-child(2){--bar:var(--teal)}
      #rs-summary td:nth-child(3){--bar:var(--accent)}
      #rs-summary :is(td:nth-child(2),td:nth-child(3)):after{content:"";position:absolute;top:calc(50% + 9px);left:20%;width:60%;height:3px;border-radius:4px;background:linear-gradient(to right,var(--bar) var(--share),var(--line) var(--share))}
      #rs-summary td.zero{color:var(--muted);font-weight:400}
      #rs-summary td:last-child{font-size:12px;color:var(--muted)}
      .foot{flex-wrap:wrap;gap:4px 13px;min-height:44px;border-top:1px solid var(--line);padding:6px 0;font-size:12px;color:var(--muted)}
      .foot details[open]{flex-basis:100%;min-width:0;max-width:100%}
      summary{width:max-content;display:flex;position:relative;z-index:1;gap:5px;align-items:center;list-style:none;min-height:26px;font-weight:500}
      summary:hover,details[open] summary{color:var(--accent)}
      summary::-webkit-details-marker{display:none}
      summary:after{content:'';width:5px;height:5px;transform:rotate(45deg);border:solid currentColor;border-width:0 1.5px 1.5px 0;margin:-3px 3px 0 2px}
      details[open] summary:after{transform:rotate(225deg);margin-top:3px}
      .rs-info-body,.hint{line-height:1.75;white-space:pre-line;max-height:120px;overflow:auto;overflow-wrap:anywhere}
      #rs-detail-section .rs-table{max-height:min(27cqh,250px);border-radius:9px;border:1px solid var(--line)}
      #xa-total,.rs-pager{margin-left:auto}
      #xa-pages,.rs-pager{display:flex;align-items:center;gap:5px;white-space:nowrap}
      .rs-pager input{width:35px;line-height:22px}
      #xa-pages button,.rs-pager button{font-size:19px;line-height:1;padding:0;width:24px;min-height:24px;border-radius:6px}
      #rs-detail-section .rs-pager{justify-content:flex-end;margin:-25px 0 6px auto;width:max-content}
      h4{font-size:12px;font-weight:600;color:var(--accent);margin-top:22px;padding-bottom:4px}
      .setting{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:16px 0;border-bottom:1px solid var(--line);font-size:14px;font-weight:600}
      .setting small{display:block;font-size:12px;font-weight:400;color:var(--muted);margin-top:4px}
      label.setting,.setting label{cursor:pointer}
      .setting .condition{margin-left:auto;font-weight:400;color:var(--muted);font-size:12px;white-space:nowrap}
      .setting input[type=checkbox]{appearance:none;width:36px;height:21px;flex:none;position:relative;background:color-mix(in srgb,var(--muted) 34%,var(--bg));border-radius:20px;transition:background .15s}
      .setting input[type=checkbox]:before{content:'';position:absolute;top:3px;left:3px;width:15px;height:15px;border-radius:50%;background:white;box-shadow:0 1px 3px #1d203a35;transition:transform .15s}
      .setting input:checked{background:var(--primary)}
      .setting input:checked:before{transform:translateX(15px)}
      #timeline-message{color:var(--accent);padding:8px 0}
      @container panel (max-height:510px){
        .xa-orbit{display:none}
        .assistant-tabs{gap:2px;padding-top:2px}
        .assistant-tabs button{min-height:52px;padding:6px 0}
        .buttons{padding:7px 0}

        .foot{min-height:34px;padding:3px 0}
        header{height:42px}
      }
      @container panel (max-width:475px){
        header,.body{--pad:12px;--rail:0px}
        header{height:46px;padding-right:9px}
        .xa-mark{width:29px;height:29px;border-radius:9px;margin-left:12px;background:#29264c}
        .xa-mark svg{width:23px;height:23px}
        .body{display:flex;flex-direction:column}
        .assistant-tabs{flex-direction:row;overflow:hidden;border-bottom:1px solid var(--line);padding:0 9px;gap:0;flex:none}
        .assistant-tabs button,.assistant-tabs button:is(:enabled:hover,[aria-selected=true],[aria-selected=true]:enabled:hover){color:var(--muted);background:none;box-shadow:none;border-radius:0;min-height:38px;padding:0;flex:1;flex-direction:row;gap:4px;border-bottom:2px solid transparent}
        .assistant-tabs button[aria-selected=true],.assistant-tabs button[aria-selected=true]:enabled:hover,.assistant-tabs button:enabled:hover{color:var(--accent);border-bottom-color:var(--accent)}
        .assistant-tabs button svg{width:16px}
        .assistant-tabs #xa-about{flex:0 0 48px;font-size:12px}
        #xa-about svg{display:none}
        .assistant-tabs #xa-about[aria-expanded=true]{color:var(--accent)}
        .xa-orbit{display:none}
        .xa-page{flex:1}

        .account-notice{order:3;flex:none}
      }
      @container panel (max-width:410px){
        .body{--pad:10px;--face:30px}
        h2{font-size:15px;gap:6px}
        h2 span{font-size:11px}
        h3{font-size:16px}
        .buttons{gap:5px;padding:10px 0 7px}
        .buttons button:not(.icon),.buttons a{padding:0 8px}
        #rs-outgoing svg,.assistant-tabs button svg,.select svg:first-child{display:none}
        .select select{padding-left:8px}

        #results .xa-fans{font-size:10px;padding-left:4px}
        #results .xa-id{font-size:10px;flex:1}
        #results .xa-name{max-width:50%}
        #results a{min-width:0}
        
        #results li{padding:8px 1px}
        #results strong:before{display:none}
        #results strong{margin-left:4px}
        #results .xa-identity{flex-wrap:nowrap}
        #results a{padding-left:37px}
        #results .xa-face{width:29px;height:29px}
        #results .xa-face{top:11px;transform:none}
        #results small{gap:3px;line-height:15px}
        .rs-summary-table th:last-child{width:19%}
        .foot{gap:4px 9px}
        .setting{font-size:13px;gap:6px}
        .setting .condition{gap:4px}
        .setting input[type=number]{width:42px}
      }
      @container panel (max-width:345px){
        .buttons{font-size:11px}
        #page-replies h3{font-size:15px}
        .buttons button:not(.icon),.buttons a{padding:0 6px}
        #rs-profile-hint svg,#xa-follow-link svg{display:none}
        .rs-footer .rs-pager{gap:2px}
        .rs-footer .rs-pager button{width:19px}
        .rs-footer .rs-pager input{width:28px}
        #rs-info summary svg{display:none}
        .foot{gap:2px 7px;font-size:11px}

        #rs-summary a{gap:5px}
        #rs-summary td:last-child{font-size:11px}
        #rs-summary td:has(.rs-mute:not([hidden])) .xa-face{display:none}
      }
      /* 两个列表共用标题栏。标题与账号区域仍用于拖动。 */
      section:has(.body:not([hidden]):is([data-view=following],[data-view=replies])) header{height:44px;padding-right:9px;gap:3px}
      header .list-actions{display:none;flex-wrap:nowrap;align-items:center;gap:4px;padding:0 8px 0 0;margin-right:4px;border-right:1px solid var(--line);cursor:default}
      section:has(.body[data-view=following]:not([hidden])) #follow-tools,
      section:has(.body[data-view=replies]:not([hidden])) #reply-tools{display:flex}
      header .list-actions :is(a,button){min-height:27px;font-size:12px;padding:0 8px;gap:4px;border-radius:7px}
      header .list-actions .icon{width:27px;height:27px;padding:0}
      header .list-actions .icon svg{width:15px;height:15px}
      header h2{font-size:15px;gap:8px;margin-right:3px}
      header h2 span{font-size:12px}
      header .xa-mark svg{width:30px}
      .list-filters{display:flex;align-items:center;gap:8px;margin:7px 0 6px;font-size:12px}
      .list-filters :is(.search,.select){min-height:28px;height:28px}
      .list-filters .select{flex:none}
      .list-filters .select select{border-radius:7px;padding:0 22px 0 9px}
      .list-filters .select svg:last-child{right:6px}
      .list-filters .search input{border-radius:7px;padding-left:27px}
      .list-filters .search svg{left:7px}
      header .list-actions #start,header .list-actions #stop,header .list-actions #rs-start,header .list-actions #rs-stop{cursor:pointer}
      .list-filters .select svg:first-child{display:none}
      #following-progress{display:flex;flex-direction:column;align-items:stretch;justify-content:center;gap:3px;min-width:0;max-width:44%;font-size:12px;line-height:16px}
      #following-progress span{display:flex;align-items:center;gap:6px;white-space:nowrap}
      #following-progress .scan-value{overflow:hidden;text-overflow:ellipsis;display:block}
      #following-progress i{font-style:normal;color:var(--accent);font-weight:650;margin-left:auto}
      #following-progress progress{width:100%;height:3px;flex:none}
      .rs-range{gap:8px;white-space:nowrap;flex:none}
      .rs-range label{gap:4px}
      .rs-range label+label{cursor:pointer}
      .rs-range input[type=number]{line-height:22px;width:42px}
      .metrics{display:flex;align-items:center;justify-content:space-between;gap:2px;background:var(--soft);border-radius:8px;padding:2px;margin:0 0 4px}
      .metrics>*{display:flex;align-items:center;justify-content:center;flex:1 1 auto;min-height:25px;line-height:1.2;gap:5px;font-size:12px;color:var(--muted);padding:0 4px;font-weight:400;border-radius:6px;white-space:nowrap}
      .metrics b{font-size:14px;font-weight:650;color:var(--ink);order:1;letter-spacing:-.2px}
      .metrics button[aria-pressed=true]{background:var(--bg);box-shadow:0 1px 4px #1d205b1f;color:var(--accent);font-weight:600}
      .metrics button[aria-pressed=true] b{color:var(--accent)}
      .metrics .warn b{color:var(--warn)}
      #rs-count>div{flex:1 0 auto;min-height:23px}
      #rs-count{margin-bottom:1px}
      #rs-count svg{width:14px;height:14px;color:var(--accent)}
      #rs-count>div:nth-child(2) svg{color:var(--teal)}
      #rs-count>div:nth-child(3) svg{transform:rotate(-42deg)}
      #rs-count>div+div{border-left:1px solid var(--line);border-radius:0}
      #rs-message,#status{line-height:16px;max-height:48px;margin:0 0 5px}
      #following-count{flex-wrap:wrap}
      #following-count button{flex:1 0 auto}
      #rs-count{flex-wrap:wrap}

      #page-following .foot,#page-replies .foot{min-height:35px;padding-block:3px;padding-right:14px}
      @container panel (max-width:555px){
        header .list-actions :is(a,button):not(.icon){padding:0 7px}
        header .list-actions #rs-outgoing svg{display:none}
        header .list-actions{padding-right:5px;margin-right:1px}
        .list-filters{gap:6px}
        .rs-range{gap:6px}
        .rs-range svg{display:none}
        .metrics>*{gap:4px;padding:0 3px}
      }
      @container panel (max-width:528px){
        section:has(.body:is([data-view=following],[data-view=replies])) header h2{flex-direction:column;align-items:flex-start;gap:0;line-height:1.22}
        header h2 span{font-size:11px;max-width:100%}
      }
      @container panel (max-width:475px){
        .body:is([data-view=following],[data-view=replies]) .assistant-tabs button{min-height:30px}
        header .list-actions :is(a,button):not(.icon){padding:0 6px}
        #rs-count svg{display:none}
        .list-filters{margin:5px 0}
        .metrics>*{gap:3px;padding:0 2px}
        .metrics b{font-size:13px}
        header .list-actions :is(button,a):not(.icon) svg{display:none}
      }
      @container panel (max-width:400px){
        header .list-actions :is(a,button):not(.icon){padding:0 5px;font-size:11px}
        header .list-actions{gap:3px;padding-right:4px;margin:0}
        header .icon{width:25px}
        header .xa-mark{margin-left:8px;width:25px;height:25px}
        header h2{font-size:14px;gap:1px;margin-left:3px}
        header h2 span{font-size:10px}
        .list-filters{gap:5px}
        .list-filters .select select{padding-left:6px;font-size:11px}
        .list-filters .search input{padding:0 5px 0 22px}
        .list-filters .search svg{width:14px;left:5px}
        .rs-range,#following-progress,.metrics>*{font-size:11px}
        .rs-range input[type=number]{width:35px}
        .rs-range label{gap:3px}
        .rs-range .long-label{display:none}
        #following-progress span{gap:4px}
        #following-progress .scan-prefix{display:none}
        .metrics b{font-size:12px}
      }
      @container panel (max-width:350px){
        header .list-actions :is(a,button):not(.icon){padding:0 4px}
        header .list-actions{padding:0;border:none}
        section:has(.body:not([hidden]):is([data-view=following],[data-view=replies])) header{padding-right:4px;gap:2px}
        .metrics>*{font-size:11px;gap:2px;padding:0 1px}
        #rs-count>div{gap:4px}
        .list-filters .search input{padding:0 4px}
        .list-filters .search svg{display:none}
      }
      @media(prefers-reduced-motion:reduce){*,*:before{transition:none!important}}
    `;
    root.innerHTML = `
      <section aria-label="X 助手">
        <header>
          <div class="xa-mark" aria-hidden="true">
            <svg width="36" height="36" viewBox="0 0 40 40" fill="none">
              <path d="M5 12 19 4l15 8-15 8Z" fill="#fff"/>
              <path d="m5 19 5-3 9 5 10-5 5 3-15 9Z" fill="#baaaff"/>
              <path d="m5 26 5-3 9 6 10-6 5 3-15 9Z" fill="#8186ff"/>
            </svg>
          </div>
          <h2>𝕏 助手</h2>
          <div class="buttons list-actions" id="follow-tools" title="" role="group" aria-label="未回关检测">
              <a id="xa-follow-link" class="primary" hidden title="在当前页面打开自己的正在关注列表">去关注页${panelIcon('arrow',15)}</a>
              <button class="primary" id="start">${panelIcon('play',15)}<span>开始扫描</span></button>
              <button class="primary" id="stop" disabled>${panelIcon('pause',15)}暂停</button>
              <button class="icon tool" id="reset" title="从顶部重新扫描" aria-label="重新扫描">${panelIcon('reset')}</button>
              <button class="icon tool" id="export" title="导出筛选结果 CSV" aria-label="导出 CSV">${panelIcon('download')}</button>
          </div>
          <div class="buttons list-actions" id="reply-tools" title="" role="group" aria-label="回复统计">
            <a id="rs-profile-hint" hidden class="primary" title="前往本人主页采集">去主页采集${panelIcon('expand',15)}</a>
            <button id="rs-start" class="primary">增量采集</button>
            <button id="rs-stop" disabled class="primary">${panelIcon('stop',14)}停止</button>
            <button id="rs-outgoing" class="tool" title="从本人回复页补采当前时间范围，合并到我回他">${panelIcon('reset',15)}补采我回他</button>
            <button id="rs-download" class="icon tool" title="导出 CSV" aria-label="导出汇总或明细">${panelIcon('download')}</button>
          </div>
          <button class="icon" id="xa-density">${panelIcon('density')}</button>
          <button class="icon" id="minimize" title="收起面板">${panelIcon('minus')}</button>
        </header>
        <div class="body" data-view="following">
          <div class="assistant-tabs">
            <div role="tablist" aria-label="切换功能">
            ${[['following','关注管理'],['replies','回复统计'],['timeline','时间线']].map(([key,label])=>
              `<button id="${key==='timeline'?'xa-gear':'xa-tab-'+key}" data-assistant-view="${key}" role="tab" aria-controls="page-${key}" aria-selected="${key==='following'}">${panelIcon(key,21)}<span>${label}</span></button>`
            ).join('')}
            </div>
            <button type="button" id="xa-about" title="关于 X 助手" aria-label="关于 X 助手" aria-controls="xa-about-card">${panelIcon('info',15)}<span>关于</span></button>
            <svg class="xa-orbit" viewBox="0 0 80 210" aria-hidden="true" fill="none" stroke="currentColor" stroke-width=".65">
              ${Array.from({length:16},(_,i)=>`<ellipse cx="25" cy="130" rx="${48+i*2.8}" ry="94" transform="rotate(${i*4-55} 28 138)"/>`).join('')}
            </svg>
          </div>
          <div class="xa-page" data-page="following" id="page-following" role="tabpanel" aria-labelledby="xa-tab-following">
            <div class="filters list-filters">
              <div id="following-progress" hidden><span></span><progress aria-label="关注名单扫描进度" hidden></progress></div>
              <label class="select" id="white-order" hidden>
                <select id="white-sort" aria-label="白名单排序">
                  <option value="default">添加顺序</option><option value="desc">粉丝降序</option><option value="asc">粉丝升序</option>
                </select>${panelIcon('down',14)}
              </label>
              <label class="search">${panelIcon('search',16)}<input type="search" id="search" placeholder="搜索账号" aria-label="搜索关注昵称或账号"></label>
              <label class="select">${panelIcon('filter',15)}
                <select id="filter" aria-label="结果类型">
                  <option value="all">全部候选</option><option value="confirmed">仅确认未回关</option>
                  <option value="abnormal">仅账号异常</option><option value="blue">仅蓝 V</option>
                  <option value="non-blue">仅非蓝 V</option><option value="urged">仅已催</option>
                  <option value="not-urged">仅未催</option><option value="unknown">回关未知</option><option value="whitelist">白名单</option>
                </select>${panelIcon('down',14)}
              </label>
            </div>
            <p id="status" aria-live="polite"><span id="following-message"></span></p>
            <div id="following-count" class="metrics" aria-label="按统计值筛选"></div>
            <ol id="results"></ol>
            <div class="following-footer foot">
              <details id="following-info"><summary>${panelIcon('info',15)}扫描说明</summary>
                <p class="hint">结果自动保存在本浏览器，导出遵循当前筛选。非蓝 V 名单包含已回关账号。白名单账号会跳过扫描。「移出」只移出白名单，下次扫描会重新检测。「取关」确认取消关注后也会移出白名单。</p>
              </details>
              <span id="xa-total"></span>
            </div>
          </div>
        </div>
        <div id="xa-about-card" popover="auto">
          <div class="about-heading">
            <span class="about-logo" aria-hidden="true"></span>
            <div><strong>𝕏 助手</strong><small>v2.1.0</small><p>关注管理 · 回复统计 · 时间线</p></div>
            <button id="xa-about-close" type="button" class="icon" aria-label="关闭关于窗口">${panelIcon('close',16)}</button>
          </div>
          <dl class="about-info">
            <dt>作者</dt><dd>Shawn Young</dd>
            <dt>X 主页</dt><dd><a id="xa-author-home" href="https://x.com/yangtingxiao" aria-label="访问 Shawn Young 的 X 主页">@yangtingxiao${panelIcon('arrow',15)}</a></dd>
            <dt>GitHub</dt><dd id="xa-github"><span aria-disabled="true">待添加</span></dd>
          </dl>
        </div>
      </section>`;
    root.prepend(skin);
    const aboutCard=root.querySelector('#xa-about-card'),aboutButton=root.querySelector('#xa-about');
    aboutCard.querySelector('.about-logo').append(root.querySelector('.xa-mark svg').cloneNode(true));
    if(/^https:\/\/github\.com\/[^\s]+$/i.test(GITHUB_URL)){
      const link=document.createElement('a');
      link.href=GITHUB_URL;link.target='_blank';link.rel='noopener noreferrer';
      link.innerHTML='访问仓库'+panelIcon('expand',15);
      aboutCard.querySelector('#xa-github').replaceChildren(link);
    }
    attachMenu(aboutButton,aboutCard);
    root.querySelector('#xa-about-close').onclick=()=>{aboutCard.hidePopover();aboutButton.focus();};
    root.querySelector('#xa-author-home').addEventListener('click',event=>{
      if(event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)return;
      aboutCard.hidePopover();
      const link=event.currentTarget;
      const native=Array.from(document.querySelectorAll('a[href*="/yangtingxiao" i]')).find(a=>
        a.origin===location.origin && a.pathname.toLowerCase().replace(/\/$/,'')===link.pathname && !a.search && !a.hash && (!a.target || a.target==='_self') && !a.hasAttribute('download'));
      if(native){event.preventDefault();native.click();}
    });
    heading = root.querySelector('h2');
    status = root.querySelector('#status');
    results = root.querySelector('#results');
    startButton = root.querySelector('#start');
    stopButton = root.querySelector('#stop');
    filter = root.querySelector('#filter');
    search = root.querySelector('#search');
    startButton.onclick = () => { void start(); };
    stopButton.onclick = () => stop();
    filter.onchange = render;
    root.querySelector('#white-sort').onchange=render;
    const pager=document.createElement('div');pager.id='xa-pages';pager.hidden=true;
    pager.innerHTML='<button aria-label="上一页">‹</button><span></span><button aria-label="下一页">›</button>';
    const step=delta=>{pager.page+=delta;results.scrollTop=0;renderFollowingPage(pager.rows);};
    pager.firstElementChild.onclick=()=>step(-1);pager.lastElementChild.onclick=()=>step(1);
    root.querySelector('.following-footer').append(pager);
    search.oninput = scheduleRender;
    installManualScrollPause(() => {
      if (running) stop('检测到手动向上浏览，已暂停自动滚动。点击“继续扫描”可恢复。');
    }, host);
    installPanelVisibility(root);
    root.querySelector('#reset').onclick = () => {void restartScan();};
    root.querySelector('#export').onclick = () => {
      const users = visibleCandidates();
      if (!users.length) { message = '当前筛选没有可导出的账号。'; render(); return; }
      const url = URL.createObjectURL(new Blob([makeCSV(users)], { type: 'text/csv;charset=utf-8;' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `x-not-following-back-${owner}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    };
    actions = createAccountActions({
      root, getOwner: () => owner || validPage() || ownHandle(), getUser: handle => records.get(handle.toLowerCase()),
      getUsers: visibleCandidates, pause: () => {if(running)stop();},
      onUrgedChange: () => {if (['urged','not-urged'].includes(filter.value)) scheduleRender();},
      onRemove: (handle, reason) => {
        if (reason==='blocked') rememberBlocked(owner || ownHandle(),handle,true);
        else if (reason!=='mutual' || records.get(handle.toLowerCase())?.isBlueVerified!==false) rememberResolved(owner || ownHandle(), handle);
        resultsDirty = true;
        const key = handle.toLowerCase(), user = records.get(key);
        if ((reason === 'mutual' || reason === 'manual-mutual') && user) {
          if (reason === 'mutual') followerHistory.observe(owner,handle,true);
          const updated = {...user, followedBy:true, relationshipCheckedAt:Date.now()};
          records.set(key, updated);apiRecords.get(owner)?.set(key, updated);
        }
        else {records.delete(key);apiRecords.get(owner)?.delete(key);}
        persistScanResults();savedResults.flush();
        scheduleRender();
      },
      onWhitelistChange: () => {
        resultsDirty = true;
        for (const [key, user] of records) if (actions?.isWhitelisted(user.handle)) records.delete(key);
        replyStatistics?.refreshBadges();
        scheduleRender();
      },
    });
    const followerCountStyle = document.createElement('style');
    followerCountStyle.textContent = `[data-testid="UserCell"] div:has(> ${followerCountSelector}) {flex-direction:row;align-items:center}`;
    document.head.append(followerCountStyle);
    new MutationObserver(() => {
      scheduleFollowerCounts();
      if (!running || observerTimer) return;
      observerTimer = setTimeout(() => { observerTimer = null; scanVisible(); }, 300);
    }).observe(document.body, { childList: true, subtree: true });
    scheduleFollowerCounts();
    const followLink=root.querySelector('#xa-follow-link');
    function syncFollowLink(){
      const actor=ownHandle();
      followLink.hidden=!actor || followingOwner(location.pathname)===actor || running;
      if(!followLink.hidden && followLink.pathname!=='/'+actor+'/following')followLink.href='/'+actor+'/following';
    }
    followLink.addEventListener('click',async event=>{
      if(event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)return;
      event.preventDefault();
      const actor=ownHandle();
      if(!actor || running || followLink.hasAttribute('aria-busy'))return;
      followLink.setAttribute('aria-busy','true');
      try { await replyStatistics.navigateProfile(actor,'following'); }
      finally {followLink.removeAttribute('aria-busy');syncFollowLink();}
    });
    syncFollowLink();
    setInterval(() => {
      window.dispatchEvent(new Event('x-assistant-tick'));
      syncFollowLink();
      observeBlockedList();
      observeProfileBadge();
      readOwnProfileFollowingTotal();
      restoreScanResults();
      if (running && validPage() !== owner) stop('页面或登录账号已改变，扫描已暂停。');
    }, 1000);
    readOwnProfileFollowingTotal();
    restoreScanResults();
    const flushResults = () => {persistScanResults();savedResults.flush();};
    window.addEventListener('storage', event => {
      const account=owner || ownHandle();
      if(event.key?.startsWith(profileBluePrefix+account+'/')) scheduleRender();
      if(event.key===followingTotalKey(account)) {followingTotals.delete(account);scheduleRender();}
      if(event.key?.startsWith(resolvedPrefix + account + '/') || event.key?.startsWith(blockedPrefix + account + '/') || event.key==='local.x.follow-check.follower-history.v1:'+account) scheduleRender();
    });
    window.addEventListener('pagehide', flushResults);
    document.addEventListener('visibilitychange', () => {if(document.hidden)flushResults();});
    installPanelUiLayout(root);
    installPanelGeometry(root);
    installFirstSeenPanel({panelRoot:root, store:firstSeen, history:followerHistory, getAccount:() => owner || validPage() || ownHandle(), getUsers:visibleCandidates, toCSV:makeCSV});
    replyStatistics?.mount(root);
    for (const button of root.querySelectorAll('[data-assistant-view]')) button.onclick=()=>setAssistantView(button.dataset.assistantView);
    setAssistantView(assistantView);
    render();
  }

  function persistScanResults(complete = false) {
    if (scanRestore || !resultsDirty || !HANDLE.test(owner)) return;
    scanSaveRevision++;
    savedResults.save(owner, [...records.values()], records.size + savedScanOffset, complete);
    resultsDirty = false;
  }

  let scanRestore,scanSaveRevision=0;
  function restoreScanResults() {
    const account = ownHandle();
    if (!account || restoredAccount === account) return;
    persistScanResults();savedResults.flush();
    if (running) stop('登录账号已改变，扫描已暂停。');
    restoredAccount = account;owner = '';records.clear();savedScanOffset = 0;resultsDirty = false;
    scanSession = null;
    const saved = savedResults.load(account);
    const fillWhiteCounts=rows=>{
      if(ownHandle()!==account)return;
      const counts=new Map(followerCounts);
      for(const user of rows||[]){
        const key=user.handle.toLowerCase();
        if(!counts.has(key) && validFollowers(user.followersCount))counts.set(key,user.followersCount);
      }
      actions?.updateWhiteCounts(counts,true);
    };
    stateStore.ready.then(()=>fillWhiteCounts(saved?.records));
    if (saved) {
      firstSeen.importRecords(account, saved.records);
      owner = account;
      savedScanOffset = Math.max(0, saved.scannedCount - saved.records.length);
      // 恢复旧结果不作为新的关注关系观察，避免覆盖较新的回关历史。
      for (const user of saved.records) {
        if (!actions?.isExcluded(user.handle) && !wasResolved(account, user)) records.set(user.handle.toLowerCase(),user);
      }
      for (const user of apiRecords.get(account)?.values() || []) putRecord(user);
      message = '已恢复上次扫描结果，可继续扫描。';
    } else {
      message = '请打开自己的“正在关注”页面。';
    }
    scheduleRender();
    if(typeof indexedDB==='undefined')return;
    const revision=scanSaveRevision;
    firstSeen.load(account).then(()=>{if (restoredAccount===account) scheduleRender();});
    scanRestore=stateStore.ready.then(()=>savedResults.migrate(account,saved)).then(durable=>{
      if (durable) {firstSeen.importRecords(account, durable.records);fillWhiteCounts(durable.records);}
      if (restoredAccount===account) scheduleRender();
      if(!durable || (saved && durable.savedAt<saved.savedAt) || restoredAccount!==account
        || ownHandle()!==account || running || scanSaveRevision!==revision)return;
      owner=account;
      records.clear();
      savedScanOffset=Math.max(0,durable.scannedCount-durable.records.length);
      for(const user of durable.records) {
        if(!actions?.isExcluded(user.handle) && !wasResolved(account,user))records.set(user.handle.toLowerCase(),user);
      }
      for(const user of apiRecords.get(account)?.values() || [])putRecord(user);
      message='已恢复上次扫描结果，可继续扫描。';
      scheduleRender();
    });
    const restoring=scanRestore;
    restoring.finally(()=>{if(scanRestore===restoring)scanRestore=null;});
  }

  function createScanResultStore() {
    const prefix = 'local.x.follow-check.scan-results.v1:';
    const pending = new Map();let timer;
    let database, durableWrite=Promise.resolve(true);
    function openDatabase() {
      if(!database)database=new Promise((resolve,reject)=>{
        const request=indexedDB.open('local.x.follow-check.scan-results',1);
        request.onupgradeneeded=()=>request.result.createObjectStore('accounts',{keyPath:'account'});
        request.onsuccess=()=>resolve(request.result);
        request.onerror=()=>reject(request.error);
      });
      return database;
    }
    async function loadDurable(account) {
      if(typeof indexedDB==='undefined')return null;
      try {
        const db=await openDatabase();
        return await new Promise((resolve,reject)=>{
          const request=db.transaction('accounts').objectStore('accounts').get(account);
          request.onsuccess=()=>resolve(request.result || null);
          request.onerror=()=>reject(request.error);
        });
      } catch {return null;}
    }
    async function persistDurable(snapshot) {
      try {
        const db=await openDatabase();
        await new Promise((resolve,reject)=>{
          const tx=db.transaction('accounts','readwrite'),store=tx.objectStore('accounts');
          const request=store.get(snapshot.account);
          request.onsuccess=()=>{
            const previous=request.result;
            if(previous && previous.savedAt>snapshot.savedAt)return;
            if(!previous || snapshot.complete){store.put(snapshot);return;}
            const records=new Map(previous.records.map(user=>[user.handle.toLowerCase(),user]));
            for(const user of snapshot.records) {
              const key=user.handle.toLowerCase(),old=records.get(key);
              if (!old) {records.set(key,user);continue;}
              const relationship=(user.relationshipCheckedAt || 0)>=(old.relationshipCheckedAt || 0)?user:old;
              const verification=hasVerification(user)
                && (!hasVerification(old) || (user.verificationCheckedAt || 0)>=(old.verificationCheckedAt || 0)) ? user : old;
              records.set(key,{...relationship,followersCount:relationship.followersCount ?? old.followersCount ?? user.followersCount,...verificationFields(verification)});
            }
            const merged=[...records.values()].filter(user=>!wasResolved(snapshot.account,user));
            store.put({...snapshot,records:merged,scannedCount:Math.max(merged.length,snapshot.scannedCount,previous.scannedCount)});
          };
          tx.oncomplete=resolve;
          tx.onabort=()=>reject(tx.error);
        });
        return true;
      } catch {return false;}
    }
    const valid = account => /^[A-Za-z0-9_]{1,15}$/.test(account || '');
    function clean(user) {
      if (!user || !valid(user.handle) || user.following !== true) return null;
      return {handle:user.handle, name:typeof user.name === 'string' ? user.name : user.handle, following:true,
        relationshipCheckedAt:Number.isFinite(user.relationshipCheckedAt)?user.relationshipCheckedAt:undefined,
        followedBy:typeof user.followedBy === 'boolean' ? user.followedBy : undefined,
        verifiedType:['Business','Government'].includes(user.verifiedType)?user.verifiedType:undefined,
        isBlueVerified:['Business','Government'].includes(user.verifiedType) ? false : typeof user.isBlueVerified === 'boolean' ? user.isBlueVerified : undefined,
        followersCount:Number.isSafeInteger(user.followersCount) && user.followersCount>=0 ? user.followersCount : undefined,
        verificationCheckedAt:Number.isFinite(user.verificationCheckedAt) ? user.verificationCheckedAt : undefined,
        profileInterstitialType:typeof user.profileInterstitialType === 'string' ? user.profileInterstitialType.slice(0,128) : undefined,
        firstSeenAt:typeof user.firstSeenAt === 'string' && Number.isFinite(Date.parse(user.firstSeenAt)) ? user.firstSeenAt : '',
        source:user.source === 'dom' ? 'dom' : 'api'};
    }
    function load(account) {
      if (!valid(account)) return null;
      account = account.toLowerCase();
      let latest = null;
      for(const type of ['localStorage','sessionStorage']) {
        try {
          const value = JSON.parse(window[type].getItem(prefix + account) || 'null');
          if(value?.version===1 && value.account===account && Array.isArray(value.records)
            && (!latest || value.savedAt>latest.savedAt)) latest=value;
        } catch (error) {console.warn('[X 未回关检测] 扫描结果读取失败',error.name);}
      }
      if(!latest)return null;
      const records=latest.records.map(clean).filter(Boolean);
      return {...latest,records,scannedCount:Number.isSafeInteger(latest.scannedCount)?Math.max(records.length,latest.scannedCount):records.length};
    }
    function flush() {
      clearTimeout(timer);timer = null;
      for (const [account,snapshot] of [...pending]) {
        if(typeof indexedDB!=='undefined') {
          pending.delete(account);
          durableWrite=durableWrite.then(async ()=>{
            if(await persistDurable(snapshot))return true;
            return saveFallback(account,snapshot);
          });
        } else {
          const saved=saveFallback(account,snapshot);
          durableWrite=Promise.resolve(saved);
          if(saved)pending.delete(account);
        }
      }
      return pending.size===0;
    }
    function saveFallback(account,snapshot) {
        const key=prefix+account,serialized=JSON.stringify(snapshot);
        try {localStorage.setItem(key,serialized);return true;}
        catch {
          try {sessionStorage.setItem(key,serialized);}
          catch(error){console.warn('[X 未回关检测] 扫描结果未能保存',error.name);}
          return false;
        }
    }
    function save(account, users, scannedCount = users.length, complete = false) {
      if (!valid(account)) return;
      account = account.toLowerCase();
      const records = users.map(clean).filter(Boolean);
      pending.set(account,{version:1,account,savedAt:new Date().toISOString(),records,complete,
        scannedCount:Number.isSafeInteger(scannedCount) ? Math.max(records.length,scannedCount) : records.length});
      if (!timer) timer = setTimeout(flush,300);
    }
    function remove(account) {
      if (!valid(account)) return;
      account = account.toLowerCase();pending.delete(account);
      try {localStorage.removeItem(prefix + account);}catch(error){console.warn('[X 未回关检测] 已保存结果未能清空',error.name);}
      try {sessionStorage.removeItem(prefix + account);}catch(error){console.warn('[X 未回关检测] 会话结果未能清空',error.name);}
    }
    async function migrate(account,legacy) {
      let durable=await loadDurable(account);
      if (!legacy) return durable;
      if ((!durable || legacy.savedAt>durable.savedAt) && await persistDurable(legacy)) durable=await loadDurable(account);
      if (!durable || durable.savedAt<legacy.savedAt) return durable;
      const handles=new Set(durable.records.map(user=>user.handle.toLowerCase()));
      let covered=durable.complete || legacy.records.every(user=>handles.has(user.handle.toLowerCase()) || wasResolved(account,user));
      if (!covered) {
        try {
          const db=await openDatabase();
          await new Promise((resolve,reject)=>{
            const tx=db.transaction('accounts','readwrite');
            tx.objectStore('accounts').put({...legacy,account:`legacy:${account}`,originalAccount:account});
            tx.oncomplete=resolve;
            tx.onabort=()=>reject(tx.error);
          });
          covered=true;
        } catch {}
      }
      if (covered) {
        for (const storage of [localStorage,sessionStorage]) try {
          const key=prefix+account, value=JSON.parse(storage.getItem(key) || 'null');
          if (value?.version===1 && value.account===account && value.savedAt<=legacy.savedAt) storage.removeItem(key);
        } catch {}
      }
      return durable;
    }
    return {save,load,flush,remove,migrate,loadDurable,wait:()=>durableWrite.then(saved=>saved && pending.size===0)};
  }

  function createPersistentState() {
    const supported = key => /^local\.x\.(?:follow-check\.(?:following-total|resolved|blocked|profile-blue|panel|follower-history|urged|whitelist)|reply-stats\.(?:outgoing|filter|ui-filter|accounts|muted)|own-post-unreplied)\.v1(?::|$)/.test(key);
    const cache = new Map(), changes = new Map();
    let db, sync;
    try {sync=new BroadcastChannel('local.x.assistant.state.v1');} catch {}
    const emit=key=>window.dispatchEvent(new StorageEvent('storage',{key,newValue:cache.get(key) ?? null}));
    function transaction(mode,work) {
      return new Promise((resolve,reject)=>{
        const tx=db.transaction('state',mode);
        const result=work(tx.objectStore('state'));
        tx.oncomplete=()=>resolve(result?.result);
        tx.onabort=()=>reject(tx.error);
      });
    }
    const ready = typeof indexedDB==='undefined' ? Promise.resolve(false) : (async()=>{
      try {
        db=await new Promise((resolve,reject)=>{
          const request=indexedDB.open('local.x.assistant.state',1);
          request.onupgradeneeded=()=>request.result.createObjectStore('state',{keyPath:'key'});
          request.onsuccess=()=>resolve(request.result);
          request.onerror=()=>reject(request.error);
          request.onblocked=()=>reject(new Error('IndexedDB upgrade blocked'));
        });
        const legacy=new Map(), oldEntries=[];
        for (const storage of [localStorage,sessionStorage]) for (const key of Object.keys(storage)) {
          if (!supported(key) || (storage===sessionStorage && !/\.(?:resolved|following-total|own-post-unreplied)\.v1:/.test(key))) continue;
          const value=storage.getItem(key);
          if (value===null) continue;
          oldEntries.push({storage,key,value});
          const previous=legacy.get(key);
          if (!previous || !key.includes('.resolved.') || Number(value)>Number(previous)) legacy.set(key,value);
        }
        await transaction(legacy.size?'readwrite':'readonly',store=>{
          const request=store.getAll();
          request.onsuccess=()=>{
            for (const row of request.result) cache.set(row.key,row.value);
            for (const [key,value] of legacy) if (!cache.has(key)) {
              cache.set(key,value);store.put({key,value});
            }
          };
        });
        for (const key of cache.keys()) if (!changes.has(key)) emit(key);
        for (const {storage,key,value} of oldEntries) {
          try {if (storage.getItem(key)===value) storage.removeItem(key);} catch {}
        }
        return true;
      } catch(error) {
        db=null;console.warn('[X助手] 状态数据库未能打开或迁移',error);
        return false;
      }
    })();
    function get(key) {
      const staged=changes.get(key);
      if (staged) return staged.value;
      if (cache.has(key)) return cache.get(key);
      let local=localStorage.getItem(key);
      if (key.includes('.resolved.')) {
        const session=sessionStorage.getItem(key);
        if (Number(session)>Number(local)) local=session;
      } else if (key.includes('.following-total.') || key.includes('own-post-unreplied')) {
        local=sessionStorage.getItem(key) ?? local;
      }
      return local;
    }
    function reconcile(key, before, after, saved) {
      if (key.includes('.resolved.')) return String(Math.max(Number(after)||0,Number(saved)||0));
      if (key.includes('.outgoing.')) {
        const next=JSON.parse(after), prior=JSON.parse(saved || 'null');
        return JSON.stringify({...next,events:mergeOutgoingReplyStatsEvents([...(prior?.events || []),...next.events])});
      }
      const whitelist=key.includes('.whitelist.');
      const history=key.includes('.follower-history.');
      if (!whitelist && !history && !/\.(?:urged|accounts|filter|muted)\.v1/.test(key)) return after;
      const map=text=>{
        const value=JSON.parse(text || (whitelist?'[]':'{}'));
        return whitelist?Object.fromEntries(value.map(item=>[item.handle.toLowerCase(),item])):value || {};
      };
      const base=map(before), edited=map(after), latest=Object.assign(Object.create(null),map(saved));
      for (const handle of Object.keys(base)) if (!Object.hasOwn(edited,handle)) delete latest[handle];
      for (const [handle,value] of Object.entries(edited)) {
        if (JSON.stringify(base[handle])===JSON.stringify(value)) continue;
        const prior=latest[handle];
        // 另一页已移出的账号不能因为更新粉丝数重新进入白名单。
        if(whitelist && Object.hasOwn(base,handle) && !prior)continue;
        if (history && prior && (prior.observedAt>value.observedAt || (prior.observedAt===value.observedAt && prior.followedBy && !value.followedBy))) continue;
        latest[handle]=history && prior ? {...value,firstFollowedAt:[prior.firstFollowedAt,value.firstFollowedAt].filter(Boolean).sort()[0]} : value;
      }
      return JSON.stringify(whitelist?Object.values(latest):latest);
    }
    function set(key,value) {
      if (typeof indexedDB==='undefined') {localStorage.setItem(key,value);return Promise.resolve(true);}
      const staged={value,before:get(key)};
      changes.set(key,staged);
      return ready.then(async available=>{
        try {
          if (!available) localStorage.setItem(key,value);
          else {
            let committed;
            await transaction('readwrite',store=>{
              const request=store.get(key);
              request.onsuccess=()=>{
                try {committed=reconcile(key,staged.before,value,request.result?.value);store.put({key,value:committed});}
                catch {request.transaction.abort();}
              };
            });
            cache.set(key,committed);
            sync?.postMessage(key);
          }
          return true;
        } catch(error) {
          console.warn('[X助手] 状态保存失败',key,error);
          window.dispatchEvent(new CustomEvent('x-assistant-storage-error',{detail:key}));
          return false;
        } finally {if (changes.get(key)===staged) changes.delete(key);}
      });
    }
    sync?.addEventListener('message',async ({data:key})=>{
      if (typeof key!=='string' || !supported(key) || !await ready) return;
      try {
        const row=await transaction('readonly',store=>store.get(key));
        if (!row || cache.get(key)===row.value) return;
        cache.set(key,row.value);emit(key);
      } catch(error) {console.warn('[X助手] 跨标签读取失败',error);}
    });
    return {ready,get,set};
  }

  function createFollowerHistoryStore() {
    const prefix = 'local.x.follow-check.follower-history.v1:';
    const cache = new Map(), dirty = new Set();
    const validHandle = value => /^[A-Za-z0-9_]{1,15}$/.test(value || '');
    const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
    let timer;
    function read(account) {
      const saved = JSON.parse(stateStore.get(prefix + account) || '{}');
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('回关记录格式异常');
      const data = Object.create(null);
      for (const [handle, entry] of Object.entries(saved)) {
        if (validHandle(handle) && entry?.everFollowed === true && typeof entry.followedBy === 'boolean' && validTime(entry.observedAt)) {
          data[handle.toLowerCase()] = {...entry, lostAt:validTime(entry.lostAt) ? entry.lostAt : ''};
        }
      }
      return data;
    }
    function entries(account) {
      if (!cache.has(account)) {
        try {cache.set(account,read(account));} catch {cache.set(account,Object.create(null));}
      }
      return cache.get(account);
    }
    function flush() {
      clearTimeout(timer);timer = null;
      for (const account of [...dirty]) {
        try {
          const current = entries(account), latest = read(account);
          for (const [handle, entry] of Object.entries(latest)) {
            const local = current[handle];
            if (!local || Date.parse(entry.observedAt) > Date.parse(local.observedAt)
              || (entry.observedAt === local.observedAt && entry.followedBy)) current[handle] = entry;
          }
          dirty.delete(account);
          stateStore.set(prefix + account,JSON.stringify(current)).then(saved=>{if(!saved) dirty.add(account);});
        } catch (error) {console.warn('[X 未回关检测] 回关记录未能保存',error.name);}
      }
    }
    function get(account, handle) {
      if (!validHandle(account) || !validHandle(handle)) return undefined;
      return entries(account.toLowerCase())[handle.toLowerCase()];
    }
    function observe(account, handle, followedBy, observedAt = Date.now()) {
      if (!validHandle(account) || !validHandle(handle)) return undefined;
      if (typeof followedBy !== 'boolean') return get(account,handle);
      account = account.toLowerCase();handle = handle.toLowerCase();
      const data = entries(account), old = data[handle];
      if (!old && !followedBy) return undefined;
      const time = new Date(observedAt).toISOString();
      if (old && Date.parse(time) < Date.parse(old.observedAt)) return old;
      data[handle] = {everFollowed:true, followedBy, observedAt:time,
        firstFollowedAt:old?.firstFollowedAt || time,
        lostAt:followedBy ? '' : old?.followedBy === false && old.lostAt ? old.lostAt : time};
      dirty.add(account);if (!timer) timer = setTimeout(flush,300);
      return data[handle];
    }
    function annotate(account, user) {
      const entry = get(account,user.handle);
      const lost = entry?.everFollowed === true && entry.followedBy === false && user.followedBy === false;
      return {...user, previouslyFollowedYou:entry?.everFollowed === true, lostFollower:lost && !accountWarning(user), followerLostAt:lost ? entry.lostAt : ''};
    }
    window.addEventListener('pagehide',flush);
    document.addEventListener('visibilitychange',()=>{if(document.hidden)flush();});
    window.addEventListener('storage',event=>{
      if (!event.key?.startsWith(prefix)) return;
      const account = event.key.slice(prefix.length);
      if (dirty.has(account)) flush();else cache.delete(account);
    });
    return {observe,get,annotate,flush};
  }

  function createFirstSeenStore() {
    const prefix = 'local.x.follow-check.first-seen.v1:';
    const cache = new Map(), loads = new Map(), dirty = new Set();
    const validHandle = value => /^[A-Za-z0-9_]{1,15}$/.test(value || '');
    const normalize = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : '';
    const earliest = (a,b) => b && (!a || b<a) ? b : a;
    let timer, database, writes = Promise.resolve();

    function merge(target, source) {
      let changed = false;
      for (const [handle, value] of Object.entries(source || {})) {
        if (!validHandle(handle)) continue;
        const key = handle.toLowerCase(), time = normalize(value);
        if (time && (!target[key] || time<target[key])) {
          target[key] = time;
          changed = true;
        }
      }
      return changed;
    }
    function entries(account) {
      if (!cache.has(account)) {
        const data = Object.create(null);
        try { merge(data, JSON.parse(localStorage.getItem(prefix + account) || '{}')); }
        catch {}
        cache.set(account, data);
      }
      return cache.get(account);
    }
    function openDatabase() {
      if (!database) database = new Promise((resolve,reject) => {
        const request = indexedDB.open('local.x.follow-check.first-seen',1);
        request.onupgradeneeded = () => request.result.createObjectStore('accounts',{keyPath:'account'});
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }).catch(error => { database = null; throw error; });
      return database;
    }
    async function access(account, values) {
      const db = await openDatabase();
      return new Promise((resolve,reject) => {
        const tx = db.transaction('accounts',values ? 'readwrite' : 'readonly');
        const store = tx.objectStore('accounts'), request = store.get(account);
        let merged;
        request.onsuccess = () => {
          merged = Object.assign(Object.create(null), request.result?.times);
          if (values && merge(merged,values)) store.put({account,times:merged});
        };
        tx.oncomplete = () => resolve(merged);
        tx.onabort = () => reject(tx.error);
      });
    }
    function markDirty(account) {
      dirty.add(account);
      if (!timer) timer = setTimeout(flush,300);
    }
    function load(account) {
      if (!loads.has(account)) loads.set(account, (async () => {
        const data = entries(account);
        try {
          const saved = await access(account);
          if (localStorage.getItem(prefix + account) || Object.entries(data).some(([key,time]) => !saved[key] || time<saved[key])) markDirty(account);
          merge(data,saved);
        } catch {
          loads.delete(account);
        }
      })());
      return loads.get(account);
    }
    function flush() {
      clearTimeout(timer);timer = null;
      for (const account of [...dirty]) {
        dirty.delete(account);
        writes = writes.then(async () => {
          try {
            const legacy=localStorage.getItem(prefix + account);
            const durable=await access(account,{...entries(account)});
            merge(entries(account),durable);
            if (legacy && localStorage.getItem(prefix + account)===legacy) {
              const old=JSON.parse(legacy);
              if (Object.entries(old).every(([handle,time])=>!validHandle(handle) || !normalize(time) || durable[handle.toLowerCase()]<=normalize(time))) {
                localStorage.removeItem(prefix + account);
              }
            }
          }
          catch (error) {
            dirty.add(account);
            console.warn('[X 未回关检测] 首次检测时间未能保存',error.name);
          }
        });
      }
      return writes;
    }
    function importRecords(account, users) {
      const times = Object.create(null);
      for (const user of users) {
        const key = user.handle.toLowerCase(), time = normalize(user.firstSeenAt);
        times[key] = earliest(times[key],time);
      }
      if (merge(entries(account),times)) markDirty(account);
    }
    function get(account, handle, savedAt) {
      const time = normalize(savedAt);
      if (!validHandle(account) || !validHandle(handle)) return time;
      return earliest(entries(account.toLowerCase())[handle.toLowerCase()] || '',time);
    }
    function record(account, handle, ...savedTimes) {
      if (!validHandle(account) || !validHandle(handle)) return '';
      account = account.toLowerCase();handle = handle.toLowerCase();
      const data = entries(account);
      const time = savedTimes.map(normalize).reduce(earliest,data[handle] || '') || new Date().toISOString();
      if (time !== data[handle]) {
        data[handle] = time;
        markDirty(account);
      }
      return time;
    }
    window.addEventListener('pagehide',flush);
    document.addEventListener('visibilitychange',() => { if (document.hidden) flush(); });
    return {record,get,load,importRecords};
  }

  const panelDateTime=new Intl.DateTimeFormat('zh-CN',{hour12:false,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const panelDate=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'});
  function formatFirstSeen(time) {
    if (!time || !Number.isFinite(Date.parse(time))) return '未记录';
    return panelDateTime.format(new Date(time));
  }

  function installFirstSeenPanel({panelRoot, store, history, getAccount, getUsers, toCSV}) {
    if (panelRoot.__xFirstSeenPanel) return panelRoot.__xFirstSeenPanel;
    const list = panelRoot.querySelector('#results');
    let interactionAccount, interactionEvents, interactionOutgoing, interactionProfiles;
    let interactionTimes = new Map();
    function updateInteractions(snapshot) {
      if (interactionAccount===snapshot?.actor && interactionEvents===snapshot?.events
        && interactionOutgoing===snapshot?.outgoingEvents && interactionProfiles===snapshot?.userProfiles) return;
      interactionAccount=snapshot?.actor;
      interactionEvents=snapshot?.events;interactionOutgoing=snapshot?.outgoingEvents;interactionProfiles=snapshot?.userProfiles;
      const people=replyStatsPeople(snapshot);
      const latest=new Map();
      for (const event of snapshot?.outgoingEvents || []) {
        if (!isOutgoingRootReply(event)) continue;
        const key=event.authorId || 'handle:' + event.author.toLowerCase();
        latest.set(key,Math.max(latest.get(key) || 0,event.repliedAt));
      }
      interactionTimes=new Map();
      for (const [key,person] of people) {
        const time=Math.max(person.lastIncomingAt || 0,latest.get(key) || 0);
        if (time>0) for (const handle of person.handles) {
          interactionTimes.set(handle,Math.max(interactionTimes.get(handle) || 0,time));
        }
      }
      if (list.childElementCount) paint();
    }
    function visibleUsers() {
      return [...list.querySelectorAll('li')].flatMap(row => {
        const link = row.querySelector('a');if (!link) return [];
        const handle = new URL(link.href).pathname.slice(1);
        const name = link.textContent.replace(new RegExp('\\s+@' + handle + '$', 'i'), '').trim();
        return [{handle, name, following:true, followedBy:row.querySelector('small')?.textContent.includes('已确认') ? false : undefined, source:'api'}];
      });
    }
    function paint() {
      const account = getAccount();
      if (!account || (list.dataset.actor && list.dataset.actor!==account)) return;
      const current = new Map((list.pageUsers || visibleUsers()).map(user => [user.handle.toLowerCase(),user]));
      for (const row of list.querySelectorAll('li')) {
        const link = row.querySelector('a'), note = row.querySelector('small');
        if (!link || !note) continue;
        const handle = new URL(link.href).pathname.slice(1);
        const at = store.get(account, handle, current.get(handle.toLowerCase())?.firstSeenAt);
        const confirmed = note.textContent.includes('已确认未回关');
        const value = current.get(handle.toLowerCase()) || {handle,followedBy:confirmed ? false : undefined};
        const user = history ? history.annotate(account,value) : value;
        row.classList.toggle('lost-follower', !!user?.lostFollower);
        row.classList.toggle('abnormal-account', !!accountWarning(user));
        const base = label(user);
        const last = interactionAccount===account ? interactionTimes.get(handle.toLowerCase()) : undefined;
        const interaction = last ? new Date(last) : null;
        const date = interaction ? panelDate.format(interaction) : "";
        const brief=value=>value.slice(0,4)===String(new Date().getFullYear())?value.slice(5,10):value.slice(0,10);
        const text='首次 '+brief(formatFirstSeen(at))+(date?' · 互动 '+brief(date):'');
        row.classList.toggle('has-interaction',!!last);
        if(note.textContent!==text+base){const tag=document.createElement('strong');tag.textContent=base;note.replaceChildren(text,tag);}
        note.title = interaction
          ? base + ' · 首次检测 ' + formatFirstSeen(at) + ' · 最后互动 ' + formatFirstSeen(interaction.toISOString())
          : base+' · 首次检测 '+formatFirstSeen(at);
        note.title += '\n脚本首次检测到该账号的时间，不是实际关注时间';
      }
      if(list.dataset.list==='whitelist')return; // 白名单保留添加顺序或粉丝数排序。
      const rows = [...list.querySelectorAll('li')].filter(row => row.querySelector('a'));
      const sorted = sortByFirstSeen(rows, row => store.get(account, new URL(row.querySelector('a').href).pathname.slice(1)), row => row.classList.contains('lost-follower'));
      if (rows.some((row, index) => row !== sorted[index])) {
        const scrollTop = list.scrollTop;
        list.append(...sorted);
        list.scrollTop = scrollTop;
      }
    }
    const hint = panelRoot.querySelector('.hint');
    if (hint && !hint.textContent.includes('首次检测时间')) hint.textContent += ' 首次检测时间保存在本浏览器中，不是关注时间。';
    panelRoot.querySelector('#export').onclick = () => {
      const rows=getUsers ? getUsers() : visibleUsers();
      const white=rows[0]?.fromWhitelist;
      const users=white?rows:sortByFirstSeen(rows.map(user => ({...(history ? history.annotate(getAccount(),user) : user), firstSeenAt:store.get(getAccount(),user.handle,user.firstSeenAt)})));
      if (!users.length) return;
      const url = URL.createObjectURL(new Blob([toCSV(users)], {type:'text/csv;charset=utf-8;'}));
      const link = document.createElement('a');link.href = url;
      link.download = `x-${white?'whitelist':'not-following-back'}-${getAccount()}-${new Date().toISOString().slice(0,10)}.csv`;
      document.body.append(link);link.click();link.remove();setTimeout(() => URL.revokeObjectURL(url),30000);
    };
    new MutationObserver(paint).observe(list, {childList:true, subtree:false});
    paint();
    panelRoot.__xFirstSeenPanel = {paint,updateInteractions};
    return panelRoot.__xFirstSeenPanel;
  }

  function createAccountActions(options) {
    const { root, getOwner, getUser, getUsers, pause, onRemove, onWhitelistChange, onUrgedChange } = options;
    const handlePattern = /^[A-Za-z0-9_]{1,15}$/;
    const removed = new Set();
    let busy = false, bearer = '';
    const list = root.querySelector('#results');
    const body = root.querySelector('.body');
    const notice = document.createElement('p');
    notice.className = 'account-notice';
    notice.setAttribute('aria-live', 'polite');
    window.addEventListener('x-assistant-storage-error',event=>{
      if (event.detail?.includes('follow-check.')) notice.textContent='X助手保存失败，请留在当前页面后重试。';
    });
    const whiteSort=root.querySelector('#white-sort');
    body.append(notice);
    new MutationObserver(()=>{notice.title=notice.textContent;}).observe(notice,{childList:true,subtree:true,characterData:true});

    const account = () => String(getOwner() || '').toLowerCase();
    const urgedKey = () => `local.x.follow-check.urged.v1:${account()}`;
    function readUrged() {
      const value = JSON.parse(stateStore.get(urgedKey()) || '{}');
      if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('催促标记数据格式异常。');
      return value;
    }
    function getUrgedHandles() {
      try {return new Set(Object.entries(readUrged()).filter(([,value]) => !!value).map(([handle]) => handle.toLowerCase()));}
      catch (error) {notice.textContent = `催促标记读取失败：${error.message}`;return null;}
    }
    function toggleUrged(handle) {
      if (busy || !isOwnAccount() || !getUser(handle)) return;
      try {
        const items = readUrged(), key = handle.toLowerCase();
        if (items[key]) delete items[key]; else items[key] = new Date().toISOString();
        stateStore.set(urgedKey(),JSON.stringify(items));
        onUrgedChange?.();
        notice.textContent = items[key] ? `已标记催过 @${handle}。` : `已取消 @${handle} 的催促标记。`;
        decorate();
      } catch (error) { notice.textContent = `催促标记保存失败：${error.message}`; }
    }
    const storageKey = name => `local.x.follow-check.whitelist.v1:${name}`;
    function readWhite(name = account()) {
      if (!name) return [];
      const value = JSON.parse(stateStore.get(storageKey(name)) || '[]');
      if (!Array.isArray(value)) throw new Error('白名单数据格式异常，请先检查浏览器存储。');
      return value.filter(item => handlePattern.test(item?.handle || ''));
    }
    let whiteSource,whiteHandles=new Set();
    function isWhitelisted(handle) {
      try {
        const key=storageKey(account()), raw=stateStore.get(key) || '[]';
        if(raw!==whiteSource){whiteHandles=new Set(readWhite().map(item=>item.handle.toLowerCase()));whiteSource=raw;}
        return whiteHandles.has(handle.toLowerCase());
      }
      catch (error) { notice.textContent = `白名单读取失败：${error.message}`; return true; }
    }
    const isExcluded = handle => removed.has(`${account()}/${handle.toLowerCase()}`) || isWhitelisted(handle);
    function writeWhite(items) {
      if (!handlePattern.test(account())) throw new Error('暂时无法确认当前账号。');
      return stateStore.set(storageKey(account()),JSON.stringify(items));
    }
    // 只使用已加载的 X 页面数据，批量更新白名单，避免逐人发请求。
    function updateWhiteCounts(counts,fillMissing=false,verifications=new Map()){
      if((!counts.size && !verifications.size) || !isOwnAccount())return;
      try {
        const items=readWhite();
        let changed=false;
        for(const item of items){
          const key=item.handle.toLowerCase(),next=verifications.get(key);
          if(next && next.verificationCheckedAt>(item.verificationCheckedAt || 0) &&
            (badgeKind(item)!==badgeKind(next) || badgeKind(withProfileVerification(account(),item))!==badgeKind(next))){
            Object.assign(item,next);changed=true;
          }
          const count=counts.get(key);
          if(!validFollowers(count) || item.followersCount===count || (fillMissing && validFollowers(item.followersCount)))continue;
          item.followersCount=count;
          changed=true;
        }
        if(changed){writeWhite(items);if(filter.value==='whitelist')scheduleRender();}
      } catch(error){notice.textContent='白名单资料更新失败，'+error.message;}
    }
    function whiteItems(){
      try {return readWhite();}
      catch(error){notice.textContent='白名单读取失败，'+error.message;return [];}
    }
    function whiteRows(query){
      const actor=account(),order=whiteSort.value;
      const matches=whiteItems().filter(item=>(item.handle+' '+(item.name||'')).toLowerCase().includes(query))
        .map(item=>withProfileVerification(actor,{
          ...item,fromWhitelist:true,firstSeenAt:firstSeen.get(actor,item.handle,item.firstSeenAt),
          followersCount:item.followersCount ?? followerCounts.get(item.handle.toLowerCase())
        }));
      if(order!=='default')matches.sort((a,b)=>{
        const x=a.followersCount,y=b.followersCount;
        if(!validFollowers(x)||!validFollowers(y))return Number(validFollowers(y))-Number(validFollowers(x));
        return order==='desc'?y-x:x-y;
      });
      return matches;
    }
    function checkedWhite(handle,actor){
      if(!handlePattern.test(handle) || !isOwnAccount() || account()!==actor || ownHandle()!==actor)return false;
      return readWhite(actor).some(item=>item.handle.toLowerCase()===handle.toLowerCase());
    }
    async function removeWhite(handle,actor){
      if(!checkedWhite(handle,actor))throw new Error('账号或白名单已变化，请重新核对。');
      const remaining=readWhite(actor).filter(entry=>entry.handle.toLowerCase()!==handle.toLowerCase());
      const saved=await writeWhite(remaining);
      if(account()!==actor || ownHandle()!==actor)throw new Error('登录账号已更改，请核对白名单。');
      if(!saved)throw new Error('白名单未能保存，请重新核对。');
      onWhitelistChange();
    }
    async function moveOut(handle,actor){
      if(busy)return;
      busy=true;decorate();
      try {
        await removeWhite(handle,actor);
        notice.textContent='@'+handle+' 已移出白名单，下次扫描会重新检测。';
      }catch(error){notice.textContent=error.message;}
      finally{busy=false;decorate();scheduleRender();}
    }
    function decorateWhite(){
      const actor=list.dataset.actor;
      for(const row of list.querySelectorAll('li')){
        const link=row.querySelector('a');if(!link)continue;
        const handle=new URL(link.href).pathname.slice(1);
        let controls=row.querySelector('.row-actions');
        if(!controls){
          controls=document.createElement('div');controls.className='row-actions';
          const move=document.createElement('button'),remove=document.createElement('button');
          move.className='white-remove';move.textContent='移出';
          move.title='仅移出白名单，保留关注';move.setAttribute('aria-label','移出白名单 @'+handle);
          move.onclick=()=>void moveOut(handle,actor);
          remove.className='unfollow';remove.textContent='取关';
          remove.title='核验并取关 @'+handle+'，确认后移出白名单';remove.setAttribute('aria-label','取关 @'+handle);
          remove.onclick=()=>void unfollow(handle,false,actor);
          controls.append(move,remove);row.append(controls);
        }
        const disabled=busy || !isOwnAccount() || actor!==account() || !isWhitelisted(handle);
        for(const button of controls.children)button.disabled=disabled;
      }
    }
    function addWhite(handle) {
      if (busy) return;
      try {
        const user = getUser(handle);
        if (!user || !handlePattern.test(handle) || !isOwnAccount()) throw new Error('请确认当前登录账号与扫描账号一致。');
        const items = readWhite();
        if (!items.some(item => item.handle.toLowerCase() === handle.toLowerCase())) {
          const entry={handle:user.handle,name:user.name || user.handle,firstSeenAt:user.firstSeenAt,...verificationFields(withProfileVerification(account(),user))};
          const count=followerCounts.get(handle.toLowerCase()) ?? user.followersCount;
          if(validFollowers(count))entry.followersCount=count;
          items.push(entry);
          writeWhite(items);
        }
        onWhitelistChange();
        notice.textContent = `@${handle} 已加入白名单，下次扫描自动跳过。`;
        decorate();
      } catch (error) { notice.textContent = error.message; }
    }
    function isOwnAccount() {
      const actor=account();
      return !!actor && ownHandle()===actor;
    }
    function observeRequest(url, headers) {
      try {
        const parsed = new URL(url, location.origin);
        if (parsed.origin !== location.origin || !parsed.pathname.startsWith('/i/api/')) return;
        const value = new Headers(headers).get('authorization');
        if (/^Bearer\s+\S+$/i.test(value || '')) bearer = value;
      } catch { /* 不影响页面原请求。 */ }
    }
    const previousFetch = window.fetch;
    window.fetch = function (...args) {
      const input = args[0];
      observeRequest(typeof input === 'string' || input instanceof URL ? input : input?.url, args[1]?.headers || input?.headers);
      return previousFetch.apply(this, args);
    };
    const previousOpen = XMLHttpRequest.prototype.open;
    const previousHeader = XMLHttpRequest.prototype.setRequestHeader;
    const xhrURLs = new WeakMap();
    XMLHttpRequest.prototype.open = function (...args) {
      xhrURLs.set(this, args[1]); return previousOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      if (name.toLowerCase() === 'authorization') observeRequest(xhrURLs.get(this), {[name]:value});
      return previousHeader.call(this, name, value);
    };
    async function request(path, method = 'GET', fields) {
      const csrf = document.cookie.split(';').map(s => s.trim()).find(s => s.startsWith('ct0='))?.slice(4);
      if (!bearer || !csrf) throw new Error('尚未取得本页登录请求信息，请刷新 X 后重新扫描再试。');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await window.fetch(`/i/api/1.1/${path}`, {
          method, credentials: 'same-origin', signal: controller.signal,
          headers: {authorization: bearer, 'x-csrf-token': decodeURIComponent(csrf),
            'x-twitter-auth-type': 'OAuth2Session', 'x-twitter-active-user': 'yes',
            'content-type': 'application/x-www-form-urlencoded'},
          ...(fields ? {body:new URLSearchParams(fields).toString()} : {}),
        });
        if (!response.ok) throw new Error(response.status === 429 ? 'X 提示请求受限，已停止，请稍后再试。' : `请求失败（${response.status}），未自动重试。`);
        const data = await response.json();
        if (data.errors?.length) throw new Error('X 拒绝了操作，未自动重试。');
        return data;
      } finally { clearTimeout(timer); }
    }
    async function relationship(handle, actingOwner) {
      const params = new URLSearchParams({source_screen_name:actingOwner, target_screen_name:handle});
      const data = await request(`friendships/show.json?${params}`);
      const rel = data.relationship;
      if (rel?.source?.screen_name?.toLowerCase() !== actingOwner || rel?.target?.screen_name?.toLowerCase() !== handle.toLowerCase()) {
        throw new Error('返回的账号不匹配，已取消操作。');
      }
      return rel;
    }
    async function unfollow(handle, block = false, whiteOwner = null) {
      if (busy) return;
      const action = block ? '拉黑并取关' : '取关';
      const user = getUser(handle), actingOwner = account();
      const fromWhite=whiteOwner!==null;
      const mutualUnfollow=!fromWhite && !block && user?.followedBy===true && user.isBlueVerified===false;
      if(!fromWhite && (!isOwnAccount() || !user || isExcluded(handle) || (user.followedBy!==false && !mutualUnfollow))){
        notice.textContent='该账号未确认未回关、在白名单中，或当前登录账号不匹配。';return;
      }
      const canProceed=()=>fromWhite
        ? !block && actingOwner===whiteOwner && checkedWhite(handle,whiteOwner)
        : isOwnAccount() && account()===actingOwner && !isExcluded(handle);
      const finishWhite=async alreadyGone=>{
        if(!isOwnAccount() || account()!==whiteOwner || ownHandle()!==whiteOwner)throw new Error('登录账号已更改，请核对操作结果。');
        removed.add(whiteOwner+'/'+handle.toLowerCase());
        onRemove(handle,'unfollowed');
        try{
          if(checkedWhite(handle,whiteOwner))await removeWhite(handle,whiteOwner);
          notice.textContent=(alreadyGone?'已不再关注':'已取关')+' @'+handle+'，已移出白名单。';
        }catch(error){notice.textContent='已确认不再关注 @'+handle+'。'+error.message;}
      };
      busy=true;pause();decorate();
      notice.textContent = `正在重新核验 @${handle}…`;
      try {
        if(!canProceed())throw new Error('账号或白名单已变化，已取消操作。');
        const rel = await relationship(handle, actingOwner);
        if(!canProceed())throw new Error('账号或白名单状态已变化，已取消操作。');
        if (rel.source.followed_by === true && !mutualUnfollow && !fromWhite) {
          onRemove(handle, 'mutual');
          notice.textContent = `@${handle} 已关注你，已取消${action}并移出候选名单。`; return;
        }
        if (rel.source.following === false) {
          if(fromWhite){await finishWhite(true);return;}
          removed.add(`${actingOwner}/${handle.toLowerCase()}`); onRemove(handle, 'unfollowed');
          notice.textContent = `你已不再关注 @${handle}，已更新名单。`; return;
        }
        const mutualWhite=fromWhite && rel.source.followed_by===true;
        if (rel.source.following!==true || (rel.source.followed_by!==false && !(mutualUnfollow && rel.source.followed_by===true) && !mutualWhite) || !/^\d+$/.test(rel.target.id_str || '')) {
          throw new Error('无法明确核验关注关系，已取消操作。');
        }
        if(mutualWhite && !window.confirm('@'+handle+' 已回关你，仍要取关并移出白名单吗？')){
          notice.textContent='已取消取关，白名单保持不变。';return;
        }
        if(!canProceed())throw new Error('账号或白名单已变化，已取消操作。');
        notice.textContent = `正在${action} @${handle}…`;
        // X automatically unfollows the target when blocking succeeds.
        const endpoint = block ? 'blocks/create.json' : 'friendships/destroy.json';
        const data = await request(endpoint, 'POST', {user_id:rel.target.id_str});
        if (!isOwnAccount() || account() !== actingOwner) throw new Error('页面或账号已变化，请在 X 页面核实操作结果。');
        if (data.id_str !== rel.target.id_str || data.screen_name?.toLowerCase() !== handle.toLowerCase()) throw new Error('操作返回的账号不匹配，请在 X 页面核实，未自动重试。');
        if (block || data.following !== false) {
          const after = await relationship(handle, actingOwner);
          if (!isOwnAccount() || account() !== actingOwner || after.target.id_str !== rel.target.id_str
            || after.source.following !== false || (block && after.source.blocking !== true && data.blocking !== true)) {
            throw new Error(`暂时未确认${action}成功，请在 X 页面核实，未自动重试。`);
          }
        }
        if(fromWhite){await finishWhite(false);return;}
        removed.add(`${actingOwner}/${handle.toLowerCase()}`); onRemove(handle, block?'blocked':'unfollowed');
        notice.textContent = `已${action} @${handle}。`;
      } catch (error) {
        notice.textContent = error.name === 'AbortError' ? '请求超时，结果未确认；请在 X 页面核实，未自动重试。' : error.message;
      } finally { busy = false; decorate(); if(fromWhite)scheduleRender(); }
    }
    function decorate() {
      if(list.dataset.list==='whitelist'){decorateWhite();return;}
      let urged = {}; const own=isOwnAccount();
      try { urged = readUrged(); } catch (error) { notice.textContent = error.message; }
      for (const row of [...list.querySelectorAll('li')]) {
        const link = row.querySelector('a');
        if (!link) continue;
        const handle = new URL(link.href).pathname.slice(1);
        if (!handlePattern.test(handle)) continue;
        if (isExcluded(handle)) { row.remove(); continue; }
        const user = getUser(handle);
        if (!user) continue;
        if (!user.following) { row.remove(); continue; }
        let buttons = row.querySelector('.row-actions');
        if (!buttons) {
          buttons = document.createElement('div'); buttons.className = 'row-actions';
          const remove = document.createElement('button'); remove.className = 'unfollow';
          remove.textContent = '取关'; remove.setAttribute('aria-label', `取关 @${handle}`); remove.onclick = () => { void unfollow(handle); };
          const white = document.createElement('button'); white.className = 'whitelist';
          white.innerHTML=panelIcon('whitelist',16)+'加入白名单';white.setAttribute('aria-label','加入白名单 @'+handle);
          white.title = `加入白名单，下次扫描跳过 @${handle}`; white.onclick = () => addWhite(handle);
          const urge = document.createElement('button'); urge.className = 'urge';urge.textContent = '催';
          urge.setAttribute('aria-label', `标记已催过 @${handle}`);
          const block = document.createElement('button'); block.className = 'block-user';
          block.textContent='取关拉黑';block.setAttribute('aria-label','拉黑并取关 @'+handle);
          const more=document.createElement('button');more.className='icon more';more.innerHTML=panelIcon('more');
          more.title='更多操作 · 加入白名单 @'+handle;more.setAttribute('aria-label',more.title);
          const menu=document.createElement('div'),caption=document.createElement('b');
          caption.textContent='@'+handle;menu.append(caption,white);
          buttons.append(remove,block,urge,more,menu);row.append(buttons);attachMenu(more,menu);
        }
        buttons.querySelector('.unfollow').onclick = () => { void unfollow(handle); };
        buttons.querySelector('.whitelist').onclick = () => addWhite(handle);
        buttons.querySelector('.unfollow').disabled = busy || typeof user.followedBy !== 'boolean' || !own;
        const block = buttons.querySelector('.block-user');
        block.title = user.followedBy===true ? '已回关，已禁用拉黑' : '重新核验未回关后，拉黑并取关 @'+handle;
        block.disabled = buttons.querySelector('.unfollow').disabled || user.followedBy === true;
        block.onclick = () => { void unfollow(handle, true); };
        buttons.querySelector('.unfollow').title = typeof user.followedBy === 'boolean' ? `取关前重新核验 @${handle}` : '页面未显示回关状态，无法直接取关';
        buttons.querySelector('.whitelist').disabled = busy || !own;
        const urge = buttons.querySelector('.urge');
        const hasUrged = !!urged[handle.toLowerCase()];
        urge.classList.toggle('is-urged', hasUrged);
        // 避免观察器因相同属性反复触发，只监听列表结构变化。
        urge.setAttribute('aria-pressed', String(hasUrged));
        urge.title = hasUrged ? '已催过，点击取消标记' : '尚未催，点击标记已催过';
        urge.disabled = busy || user.followedBy === true || !isOwnAccount();urge.onclick = () => toggleUrged(handle);
      }
    }
    root.querySelector('#export').onclick = () => {
      const users = getUsers().filter(user => !isExcluded(user.handle));
      if (!users.length) { notice.textContent = '当前筛选没有可导出的账号。'; return; }
      const cell = value => {
        let text = String(value ?? '');
        if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
        return `"${text.replaceAll('"','""')}"`;
      };
      const csv = '\uFEFF' + [['账号','昵称','主页','判定'],...users.map(user => [
        `@${user.handle}`,user.name,`https://x.com/${user.handle}`,user.followedBy === false ? '已确认未回关' : '未显示回关状态',
      ])].map(row=>row.map(cell).join(',')).join('\r\n');
      const url = URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8;'}));
      const link = document.createElement('a'); link.href = url;
      link.download = `x-not-following-back-${account()}-${new Date().toISOString().slice(0,10)}.csv`;
      document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
    };




    window.addEventListener('storage', event => {
      if(event.key===storageKey(account())){onWhitelistChange();decorate();}
      if (event.key === urgedKey()) {onUrgedChange?.();decorate();}
    });
    decorate();
    return {readWhite,whiteItems,whiteRows,isWhitelisted,isExcluded,decorate,updateWhiteCounts,observeRequest,addWhite,unfollow,getUrgedHandles};
  }

  // 回复统计只提取时间线条目中的帖子，不递归引用帖/转帖内部的内容。
  function readReplyStatsTimeline(payload, kind) {
    const timeline = kind === 'home' ? payload?.data?.home?.home_timeline_urt : kind === 'profile'
      ? payload?.data?.user?.result?.timeline?.timeline || payload?.data?.user?.result?.timeline_v2?.timeline
      : payload?.data?.threaded_conversation_with_injections_v2;
    const instructions = timeline?.instructions;
    if (!Array.isArray(instructions)) throw new Error('X 未返回可识别的时间线，已保留已有结果');
    const tweets = new Map(), cursors = new Map();
    let unavailable = 0;
    function visit(value, pinned = false) {
      if (!value || typeof value !== 'object') return;
      if (value.promotedMetadata || value.promoted_metadata) return;
      if (value.tweet_results) {
        let tweet = value.tweet_results.result;
        if (tweet?.__typename === 'TweetWithVisibilityResults') tweet = tweet.tweet;
        const legacy = tweet?.legacy, user = tweet?.core?.user_results?.result;
        const id = tweet?.rest_id || legacy?.id_str;
        const author = user?.core?.screen_name || user?.legacy?.screen_name; rememberFace(author,user);
        const createdAt = Date.parse(legacy?.created_at || '');
        if (/^\d+$/.test(id || '') && HANDLE.test(author || '') && Number.isFinite(createdAt)) {
          const verification=apiVerification(user);
          if(badgeKind(verification))observeVerification(author,verification);
          const previous = tweets.get(id);
          tweets.set(id, {id, author, authorId:user.rest_id || legacy.user_id_str || '', authorName:user.core?.name || user.legacy?.name || '', createdAt,
            parentId:legacy.in_reply_to_status_id_str || '', rootId:legacy.conversation_id_str || '',
            ...verification,
            recipient:legacy.in_reply_to_screen_name || '', recipientId:legacy.in_reply_to_user_id_str || '', retweet:!!legacy.retweeted_status_result,
            replyCount:Number.isSafeInteger(legacy.reply_count) ? legacy.reply_count : null,
            pinned:pinned || !!previous?.pinned});
        } else unavailable++;
        return;
      }
      if (typeof value.cursorType === 'string' && typeof value.value === 'string'
        && ['Bottom','ShowMore','ShowMoreThreads'].includes(value.cursorType)) {
        cursors.set(value.value,{value:value.value,type:value.cursorType});return;
      }
      for (const child of Object.values(value)) visit(child,pinned || value.type === 'TimelinePinEntry');
    }
    for (const instruction of instructions) visit(instruction);
    return {tweets:[...tweets.values()], cursors:[...cursors.values()], unavailable};
  }

  function selectReplyStatsPosts(tweets, actor, from, to) {
    return tweets.filter(tweet => tweet.author.toLowerCase() === actor.toLowerCase()
      && !tweet.parentId && !tweet.retweet && tweet.createdAt <= to
      && (tweet.pinned || tweet.createdAt > from));
  }

  function addReplyStatsEvents(snapshot, postId, tweets, windowStart = snapshot.windowStart, windowEnd = snapshot.windowEnd) {
    if (!snapshot.posts.some(post => post.id === postId)) return;
    observeReplyStatsPeople(snapshot,tweets);
    const names={...snapshot.userNames};let named=false;
    for(const tweet of tweets)if(typeof tweet.authorName==='string' && tweet.authorName.trim()) {
      const name=tweet.authorName.trim();names[`handle:${tweet.author.toLowerCase()}`]=name;
      if(tweet.authorId)names[`id:${tweet.authorId}`]=name;named=true;
    }
    if(named)snapshot.userNames=names;
    const ids = new Set(snapshot.events.map(event => event.replyId));
    for (const tweet of tweets) {
      if (tweet.parentId !== postId || tweet.author.toLowerCase() === snapshot.actor || tweet.retweet
        || tweet.createdAt <= windowStart || tweet.createdAt > windowEnd || ids.has(tweet.id)) continue;
      snapshot.events.push({replyId:tweet.id, author:tweet.author, authorId:tweet.authorId,
        postId, repliedAt:tweet.createdAt});ids.add(tweet.id);
    }
    snapshot.events = firstReplyStatsEvents(snapshot.events);
  }

  function firstReplyStatsEvents(events) {
    const pairs = new Set();
    return [...(events || [])].sort((a,b)=>a.repliedAt-b.repliedAt || a.replyId.localeCompare(b.replyId)).filter(event=>{
      const pair = `${event.authorId || event.author.toLowerCase()}/${event.postId}`;
      if (pairs.has(pair)) return false;
      pairs.add(pair);return true;
    });
  }

  function observeReplyStatsPeople(snapshot,tweets,now=Date.now()) {
    const people={...snapshot.userProfiles};let changed=false;
    const ownPosts=new Set((snapshot.posts || []).map(post=>post.id));
    for(const tweet of tweets) {
      if(!HANDLE.test(tweet.author || '') || tweet.retweet || !Number.isFinite(tweet.createdAt) || tweet.createdAt>now)continue;
      const key=tweet.authorId || `handle:${tweet.author.toLowerCase()}`,old=people[key];
      const lastActiveAt=Math.max(old?.lastActiveAt || 0,tweet.createdAt);
      const lastIncomingAt=Math.max(old?.lastIncomingAt || 0,
        ownPosts.has(tweet.parentId) && tweet.author.toLowerCase()!==snapshot.actor?tweet.createdAt:0);
      const updated=hasVerification(tweet) && (!hasVerification(old) || badgeKind(tweet)!==badgeKind(old));
      if(!updated && old?.handle===tweet.author && old.lastActiveAt===lastActiveAt && (old.lastIncomingAt || 0)===lastIncomingAt)continue;
      const badge=updated?{...verificationFields(tweet),verificationCheckedAt:now}:{};
      people[key]={...old,...badge,handle:tweet.author,handles:[...new Set([...(old?.handles || []),old?.handle,tweet.author].filter(Boolean).map(handle=>handle.toLowerCase()))],observedAt:now,lastActiveAt,lastIncomingAt};changed=true;
    }
    if(changed)snapshot.userProfiles=people;
    return changed;
  }

  // Event/profile updates replace their collections. Share derived indexes across panel and timeline.
  const replyIndexes=new WeakMap();
  function replyIndex(snapshot) {
    if(!snapshot)return {};
    const {actor,events,outgoingEvents,userProfiles}=snapshot;
    let index=replyIndexes.get(snapshot);
    if(!index || index.actor!==actor || index.events!==events ||
       index.outgoingEvents!==outgoingEvents || index.userProfiles!==userProfiles) {
      index={actor,events,outgoingEvents,userProfiles};
      replyIndexes.set(snapshot,index);
    }
    return index;
  }
  function replyStatsPeople(snapshot) {
    const index=replyIndex(snapshot);
    if(index.people)return index.people;
    const people=new Map();
    for(const event of [...(snapshot?.events || []),...(snapshot?.outgoingEvents || [])]) {
      const key=event.authorId || `handle:${event.author.toLowerCase()}`;
      const old=people.get(key) || {handles:new Set(),at:0,lastActiveAt:0};
      old.handles.add(event.author.toLowerCase());
      if(event.repliedAt>=old.at){old.handle=event.author;old.at=event.repliedAt;}
      people.set(key,old);
    }
    // 我回复他的时间不是他的活动时间；只有他本人发布的内容可作为活动依据。
    for(const event of snapshot?.events || []) {
      const person=people.get(event.authorId || `handle:${event.author.toLowerCase()}`);
      person.lastActiveAt=Math.max(person.lastActiveAt,event.repliedAt);
      person.lastIncomingAt=Math.max(person.lastIncomingAt || 0,event.repliedAt);
    }
    for(const [key,value] of Object.entries(snapshot?.userProfiles || {})) {
      const old=people.get(key) || {handles:new Set(),at:0,lastActiveAt:0};
      old.handles.add(value.handle.toLowerCase());
      for(const handle of value.handles || [])old.handles.add(handle);
      if(value.observedAt>=old.at){old.handle=value.handle;old.at=value.observedAt;}
      old.lastActiveAt=Math.max(old.lastActiveAt,value.lastActiveAt || 0);
      old.lastIncomingAt=Math.max(old.lastIncomingAt || 0,value.lastIncomingAt || 0);people.set(key,old);
    }
    return index.people=people;
  }

  const visibleSummaries=new WeakMap();
  function summarizeReplyStats(snapshot,includeOutgoingOnly=false) {
    if(includeOutgoingOnly && visibleSummaries.has(snapshot)){
      let cached=visibleSummaries.get(snapshot);
      if(!cached)visibleSummaries.set(snapshot,cached=buildReplySummary(snapshot,true));
      return cached.slice();
    }
    const index=replyIndex(snapshot), field=includeOutgoingOnly?'allRows':'incomingRows';
    return (index[field] ||= buildReplySummary(snapshot,includeOutgoingOnly)).slice();
  }
  function buildReplySummary(snapshot,includeOutgoingOnly) {
    const users = new Map(), pairs = new Set();
    const people=replyStatsPeople(snapshot);
    const outgoingById=new Map(),outgoingByHandle=new Map();
    const outgoing=mergeOutgoingReplyStatsEvents(snapshot?.outgoingEvents).filter(isOutgoingRootReply);
    for(const event of outgoing) {
      if(event.authorId)outgoingById.set(event.authorId,(outgoingById.get(event.authorId)||0)+1);
      const handle=event.author.toLowerCase();outgoingByHandle.set(handle,(outgoingByHandle.get(handle)||0)+1);
    }
    for (const event of snapshot?.events || []) {
      const identity = event.authorId || event.author.toLowerCase();
      const pair = `${identity}/${event.postId}`;
      if (pairs.has(pair)) continue;
      pairs.add(pair);
      const user = users.get(identity) || {handle:event.author,name:snapshot.userNames?.[`id:${event.authorId}`] || snapshot.userNames?.[`handle:${event.author.toLowerCase()}`] || '',count:0,
        outgoingCount:outgoingById.get(event.authorId) ?? outgoingByHandle.get(event.author.toLowerCase()) ?? 0};
      user.count++;users.set(identity,user);
    }
    if(includeOutgoingOnly) {
      const byHandle=new Map([...users.values()].map(user=>[user.handle.toLowerCase(),user]));
      for(const event of outgoing) {
        const handle=event.author.toLowerCase(),identity=event.authorId || handle;
        if(users.has(identity) || byHandle.has(handle))continue;
        const user={handle:event.author,name:snapshot.userNames?.[`id:${event.authorId}`] || snapshot.userNames?.[`handle:${handle}`] || '',count:0,
          outgoingCount:outgoingById.get(event.authorId) ?? outgoingByHandle.get(handle) ?? 0};
        users.set(identity,user);byHandle.set(handle,user);
      }
    }
    for(const [identity,user] of users) {
      const person=people.get(identity) || people.get(`handle:${user.handle.toLowerCase()}`);
      if(person){user.handle=person.handle;user.handles=[...person.handles];user.lastActiveAt=person.lastActiveAt;user.lastIncomingAt=person.lastIncomingAt || 0;}
      user.authorId=identity.startsWith('handle:') || !/^\d+$/.test(identity)?'':identity;
    }
    return [...users.values()].sort((a,b) => b.count-a.count || a.handle.toLowerCase().localeCompare(b.handle.toLowerCase()));
  }

  function replyStatsCSV(snapshot) {
    const at = new Date(snapshot.statisticsAt);
    const date = `${at.getFullYear()}-${String(at.getMonth()+1).padStart(2,'0')}-${String(at.getDate()).padStart(2,'0')}`;
    return '\uFEFF' + [['ID','次数','统计日期'],...summarizeReplyStats(snapshot).map(user => [
      `@${user.handle}`,user.count,date,
    ])].map(row=>row.map(csvCell).join(',')).join('\r\n');
  }

  function replyStatsDetails(snapshot) {
    return firstReplyStatsEvents(snapshot?.events).map(event=>({...event,counted:true}));
  }

  function replyStatsDetailsCSV(snapshot) {
    return '\uFEFF' + [['回复唯一ID','ID','帖子ID','回复时间','计入次数','统计日期'],...replyStatsDetails(snapshot).map(event=>[
      event.replyId,`@${event.author}`,event.postId,formatFirstSeen(new Date(event.repliedAt).toISOString()),event.counted?1:0,
      formatFirstSeen(snapshot.statisticsAt),
    ])].map(row=>row.map(csvCell).join(',')).join('\r\n');
  }

  function isOutgoingRootReply(event) {
    return /^\d+$/.test(event.postId || '') && event.rootPostId===event.postId;
  }

  function mergeOutgoingReplyStatsEvents(events = []) {
    // 旧数据保留；后续确认同一目标为主帖时，也核实该目标较早的记录。
    const roots=new Set(events.filter(isOutgoingRootReply).map(event=>event.postId));
    return firstReplyStatsEvents(events.map(event=>roots.has(event.postId)?{...event,rootPostId:event.postId}:event));
  }

  function mergeReplyStatsArchive(previous, incoming) {
    if (!previous || previous.actor!==incoming.actor) return {...incoming,events:firstReplyStatsEvents(incoming.events),outgoingEvents:mergeOutgoingReplyStatsEvents(incoming.outgoingEvents)};
    const latest=Date.parse(previous.statisticsAt)>Date.parse(incoming.statisticsAt)?previous:incoming;
    const posts=new Map([...previous.posts,...incoming.posts].map(post=>[post.id,post]));
    const userProfiles={...previous.userProfiles};
    for(const [key,value] of Object.entries(incoming.userProfiles || {})) {
      const old=userProfiles[key];
      userProfiles[key]={...(old?.observedAt>value.observedAt?old:value),handles:[...new Set([...(old?.handles || []),...(value.handles || []),old?.handle,value.handle].filter(Boolean).map(handle=>handle.toLowerCase()))],lastActiveAt:Math.max(old?.lastActiveAt || 0,value.lastActiveAt || 0),lastIncomingAt:Math.max(old?.lastIncomingAt || 0,value.lastIncomingAt || 0)};
      const verified=(old?.verificationCheckedAt||0)>(value.verificationCheckedAt||0)?old:value;
      if(hasVerification(verified))Object.assign(userProfiles[key],verificationFields(verified));
    }
    return {...latest,posts:[...posts.values()],events:firstReplyStatsEvents([...previous.events,...incoming.events]),
      userProfiles,
      userNames:previous.userNames || incoming.userNames?{...previous.userNames,...incoming.userNames}:undefined,
      outgoingEvents:mergeOutgoingReplyStatsEvents([...(previous.outgoingEvents || []),...(incoming.outgoingEvents || [])]),
      windowStart:Math.min(previous.windowStart,incoming.windowStart),windowEnd:Math.max(previous.windowEnd,incoming.windowEnd)};
  }

  function filterReplyStats(snapshot, hours = 24, now = Date.now()) {
    if (!snapshot) return null;
    const from=hours===null?0:Math.max(0,now-hours*3600000);
    const userProfiles={...snapshot.userProfiles};
    for(const [key,person] of replyStatsPeople(snapshot))userProfiles[key]={...userProfiles[key],handle:person.handle,handles:[...person.handles],observedAt:person.at,lastActiveAt:person.lastActiveAt,lastIncomingAt:person.lastIncomingAt || 0};
    return {...snapshot,userProfiles,events:firstReplyStatsEvents(snapshot.events).filter(event=>event.repliedAt>from && event.repliedAt<=now),
      outgoingEvents:mergeOutgoingReplyStatsEvents(snapshot.outgoingEvents).filter(event=>isOutgoingRootReply(event) && event.repliedAt>from && event.repliedAt<=now),
      windowStart:from,windowEnd:now,statisticsAt:new Date(now).toISOString()};
  }

  function createReplyStatsArchive(databaseName = 'local.x-assistant.reply-history.v1') {
    let opening;
    function database() {
      if (!opening) opening=new Promise((resolve,reject)=>{
        const request=indexedDB.open(databaseName,1);
        request.onupgradeneeded=()=>request.result.createObjectStore('accounts',{keyPath:'actor'});
        request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
      });
      return opening;
    }
    async function load(actor) {
      const db=await database();
      return new Promise((resolve,reject)=>{const request=db.transaction('accounts','readonly').objectStore('accounts').get(actor);
        request.onsuccess=()=>resolve(request.result || null);request.onerror=()=>reject(request.error);});
    }
    async function save(value) {
      const db=await database();
      return new Promise((resolve,reject)=>{
        const tx=db.transaction('accounts','readwrite'), store=tx.objectStore('accounts');
        let merged;
        const request=store.get(value.actor);
        request.onsuccess=()=>{merged=mergeReplyStatsArchive(request.result,value);store.put(merged);};
        tx.oncomplete=()=>resolve(merged);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error || new Error('历史保存中断'));
      });
    }
    return {load,save,close:async()=>{if(opening)(await opening).close();}};
  }

  function sortHomeTimelineByTime(payload) {
    const timeline=payload?.data?.home?.home_timeline_urt;
    if(!Array.isArray(timeline?.instructions))return payload;
    let changed=false;
    const instructions=timeline.instructions.map(instruction=>{
      if(!Array.isArray(instruction.entries))return instruction;
      const posts=[];
      instruction.entries.forEach((entry,index)=>{
        let tweet=entry.content?.itemContent?.tweet_results?.result;
        if(tweet?.__typename==='TweetWithVisibilityResults')tweet=tweet.tweet;
        const time=Date.parse(tweet?.legacy?.created_at || '');
        if(Number.isFinite(time))posts.push({entry,index,time});
      });
      const sorted=[...posts].sort((a,b)=>b.time-a.time);
      if(sorted.every((post,index)=>post===posts[index]))return instruction;
      const entries=[...instruction.entries];
      // Keep X's slot sort indexes and pagination cursors in place.
      sorted.forEach((post,index)=>{
        const slot=posts[index];
        entries[slot.index]={...post.entry,sortIndex:slot.entry.sortIndex};
      });
      changed=true;
      return {...instruction,entries};
    });
    return changed?{...payload,data:{...payload.data,home:{...payload.data.home,home_timeline_urt:{...timeline,instructions}}}}:payload;
  }

  const incomingCache=new WeakMap();
  function historicalResponders(history,actor) {
    if(!actor || history?.actor!==actor)return new Map();
    const {events,outgoingEvents,userProfiles}=history;
    const cached=incomingCache.get(history);
    if(cached && cached.events===events && cached.outgoingEvents===outgoingEvents && cached.userProfiles===userProfiles)return cached.handles;
    const handles=new Map();
    for(const person of replyStatsPeople(history).values())
      if(person.lastIncomingAt>0)for(const name of person.handles)handles.set(name.toLowerCase(),1);
    for(const row of summarizeReplyStats(history))for(const name of row.handles || [row.handle]){
      const handle=name.toLowerCase();handles.set(handle,Math.max(row.count,handles.get(handle) || 0));
    }
    incomingCache.set(history,{events,outgoingEvents,userProfiles,handles});
    return handles;
  }

  const hasReplyQuota = (n,m) => m < Math.min(n + 1, 3);

  function filterHomeReplyStatsTimeline(payload,actor,snapshot,{onlyMarked=true,onlyQuota=false,onlyHistorical=false,historyMin=1,history=snapshot,hours=null,now=Date.now()}={}) {
    const timeline=payload?.data?.home?.home_timeline_urt;
    if(!actor || !Array.isArray(timeline?.instructions))return payload;
    const aliases=row=>row.handles || [row.handle.toLowerCase()];
    const handles=new Set(onlyMarked?summarizeReplyStats(snapshot).flatMap(aliases):[]);
    const historical=onlyHistorical?historicalResponders(history,actor):null;
    const quotaRows=onlyQuota?summarizeReplyStats(snapshot,true):[];
    const overQuota=new Set(quotaRows.filter(row=>!hasReplyQuota(row.count,row.outgoingCount)).flatMap(aliases));
    if(onlyQuota && history!==snapshot) {
      const current=new Set(quotaRows.flatMap(aliases));
      for(const row of summarizeReplyStats(history,true)) {
        if(row.outgoingCount && !row.count && !row.lastIncomingAt) {
          for(const handle of aliases(row))if(!current.has(handle))overQuota.add(handle);
        }
      }
    }
    const from=Number.isFinite(hours) && hours>0?now-hours*3600000:null;
    const keep=item=>{
      if(!item?.tweet_results)return true;
      let tweet=item.tweet_results.result;
      if(tweet?.__typename==='TweetWithVisibilityResults')tweet=tweet.tweet;
      if(from!==null) {
        const createdAt=Date.parse(tweet?.legacy?.created_at || '');
        if(!Number.isFinite(createdAt) || createdAt<from || createdAt>now)return false;
      }
      if(!onlyMarked && !onlyQuota && !onlyHistorical)return true;
      const user=tweet?.core?.user_results?.result;
      const handle=(user?.core?.screen_name || user?.legacy?.screen_name || '').toLowerCase();
      if(historical && (historical.get(handle) || 0)<historyMin)return false;
      return handle===actor || ((!onlyMarked || handles.has(handle)) && !overQuota.has(handle));
    };
    const entry=value=>{
      const content=value?.content;
      if(content?.itemContent && !keep(content.itemContent))return null;
      if(Array.isArray(content?.items)) {
        const items=content.items.filter(value=>keep(value.item?.itemContent));
        if(!items.length)return null;
        return {...value,content:{...content,items}};
      }
      return value;
    };
    const instructions=timeline.instructions.map(instruction=>{
      if(Array.isArray(instruction.entries))return {...instruction,entries:instruction.entries.map(entry).filter(Boolean)};
      if(instruction.entry){const kept=entry(instruction.entry);return kept?{...instruction,entry:kept}:null;}
      return instruction;
    }).filter(Boolean);
    return {...payload,data:{...payload.data,home:{...payload.data.home,home_timeline_urt:{...timeline,instructions}}}};
  }

  function homeTimelineEntries(payload) {
    return (payload?.data?.home?.home_timeline_urt?.instructions || []).flatMap(item=>item.entries || (item.entry?[item.entry]:[]));
  }
  function homeTimelinePostCount(payload) {
    return homeTimelineEntries(payload).filter(entry=>entry.content?.itemContent?.tweet_results
      || entry.content?.items?.some(item=>item.item?.itemContent?.tweet_results)).length;
  }
  function homeTimelineBottom(payload) {
    return homeTimelineEntries(payload).find(entry=>entry.content?.cursorType==='Bottom')?.content?.value || '';
  }
  function mergeHomeTimelinePages(first,last) {
    const entries=new Map();let extra=0;
    for(const entry of [...homeTimelineEntries(first),...homeTimelineEntries(last)]) {
      if(entry.content?.cursorType==='Bottom')continue;
      if(entry.content?.cursorType==='Top' && entries.has('cursor-top'))continue;
      entries.set(entry.content?.cursorType==='Top'?'cursor-top':entry.entryId || `extra-${extra++}`,entry);
    }
    const bottom=homeTimelineEntries(last).find(entry=>entry.content?.cursorType==='Bottom');
    if(bottom)entries.set('cursor-bottom',bottom);
    const timeline=first.data.home.home_timeline_urt;
    const controls=timeline.instructions.filter(item=>!item.entries && !item.entry && item.type!=='TimelineTerminateTimeline');
    const ending=(last.data?.home?.home_timeline_urt?.instructions || []).filter(item=>item.type==='TimelineTerminateTimeline');
    return {...first,data:{...first.data,home:{...first.data.home,home_timeline_urt:{...timeline,
      instructions:[...controls,{type:'TimelineAddEntries',entries:[...entries.values()]},...ending]}}}};
  }

  function installReplyCountBadges(getSnapshot,getHistory=getSnapshot,getLiveRelationship=()=>null,isQuotaEnabled=()=>false,isHistoryEnabled=()=>false) {
    const quotaStyle=document.createElement('style');
    quotaStyle.textContent='html[data-x-home-history] article[data-testid="tweet"]:has([data-x-no-history]),html[data-x-home-quota] article[data-testid="tweet"]:has([data-x-over-quota]){display:none!important}';
    document.head.append(quotaStyle);
    const quotaVisibility=new Map();
    const cardQuotaVisibility=new WeakMap();
    let homeBehindComposer=false;
    const syncQuotaScope=()=>{
      const path=location.pathname;
      if(!/^\/(?:compose\/)?post\/?$/.test(path))homeBehindComposer=/^\/home\/?$/.test(path);
      document.documentElement.toggleAttribute('data-x-home-history',homeBehindComposer && isHistoryEnabled());
      document.documentElement.toggleAttribute('data-x-home-quota',homeBehindComposer && isQuotaEnabled());
    };
    let timer, previousEvents, previousOutgoingEvents, previousProfiles, previousHistoryEvents, previousHistoryOutgoing, previousHistoryProfiles, previousActor, counts = new Map();
    let openingReplyUntil=0,resumeTimer;
    let pendingReplyActor='';
    function updateNewMark(block,handle,actor,whitelisted) {
      let mark=block.querySelector('[data-x-new-nonfollower]'),user;
      const icon=block.querySelector('[data-testid="icon-verified"]');
      if(!actor || !handle || handle===actor || !icon){mark?.remove();return;}
      const article=block.closest('article[data-testid="tweet"]');
      let fiber=article?.[Object.keys(article).find(key=>key.startsWith('__reactFiber'))];
      for(let depth=0;fiber && depth<32;depth++,fiber=fiber.return) {
        const tweet=fiber.memoizedProps?.tweet;
        const candidate=tweet?.user || tweet?.core?.user_results?.result;
        const name=candidate?.core?.screen_name || candidate?.legacy?.screen_name || candidate?.screen_name;
        if(name?.toLowerCase()===handle){user=candidate;break;}
      }
      const live=getLiveRelationship(handle,actor);
      const followedBy=booleanField(live?.followedBy,user?.relationship_perspectives?.followed_by,user?.legacy?.followed_by,user?.followed_by);
      const following=booleanField(live?.following,user?.relationship_perspectives?.following,user?.legacy?.following,user?.following);
      const label=following===false?'新':following===true && followedBy===false && !whitelisted?'单':'';
      const type=user?.verification?.verified_type || user?.legacy?.verified_type || user?.verified_type;
      if(!label || user?.is_blue_verified!==true || ['Business','Government'].includes(type)) {
        mark?.remove();return;
      }
      if(!mark) {
        mark=document.createElement('span');
        mark.style.cssText='font:600 11px/16px system-ui,sans-serif;margin-left:4px;white-space:nowrap;border-radius:4px;padding:1px 4px;background:color-mix(in srgb,currentColor 10%,transparent)';
      }
      if(mark.textContent!==label)mark.textContent=label;
      const markColor=label==='新'?'rgb(0, 86, 179)':'rgb(29, 155, 240)';
      if(mark.style.color!==markColor)mark.style.color=markColor;
      mark.title=label==='单'?'你已关注他，但他尚未关注你':'你尚未关注他';
      if(mark.dataset.xNewNonfollower!==handle)mark.dataset.xNewNonfollower=handle;
      const anchor=icon.parentElement?.tagName==='SPAN'?icon.parentElement:icon;
      if(anchor.nextSibling!==mark)anchor.after(mark);
    }
    function composerVisible() {
      return [...document.querySelectorAll('[role="dialog"] [data-testid^="tweetTextarea_"]')].some(editor=>{
        for(let node=editor;node && node!==document.body;node=node.parentElement) {
          if(node.hidden || node.getAttribute('aria-hidden')==='true')return false;
          const style=getComputedStyle(node);
          if(style.display==='none' || style.visibility==='hidden' || style.visibility==='collapse')return false;
        }
        return true;
      });
    }
    function deferConfirmedReply() {
      if(pendingReplyActor && pendingReplyActor===ownHandle())timer=setTimeout(paint,250);
      else pendingReplyActor='';
    }
    function render() {
      clearTimeout(timer);timer=null;
      syncQuotaScope();
      if (/^\/post\/?$/.test(location.pathname)) {openingReplyUntil=0;deferConfirmedReply();return;}
      if (/^\/compose(?:\/|$)/.test(location.pathname)) {openingReplyUntil=0;deferConfirmedReply();return;}
      if (Date.now()<openingReplyUntil) {deferConfirmedReply();return;}
      if (composerVisible()) {deferConfirmedReply();return;}
      pendingReplyActor='';
      const me=ownHandle(), snapshot=getSnapshot(),history=getHistory();
      const events=snapshot?.actor===me ? snapshot.events : null;
      if (events!==previousEvents || snapshot?.outgoingEvents!==previousOutgoingEvents || snapshot?.userProfiles!==previousProfiles
        || history?.events!==previousHistoryEvents || history?.outgoingEvents!==previousHistoryOutgoing || history?.userProfiles!==previousHistoryProfiles || me!==previousActor) {
        previousEvents=events;previousOutgoingEvents=snapshot?.outgoingEvents;previousActor=me;
        previousProfiles=snapshot?.userProfiles;
        counts=new Map((events?summarizeReplyStats(snapshot,true):[]).flatMap(row=>(row.handles || [row.handle.toLowerCase()]).map(handle=>[handle,row])));
        previousHistoryEvents=history?.events;previousHistoryOutgoing=history?.outgoingEvents;previousHistoryProfiles=history?.userProfiles;
        // 从未回复过我的账号，即使我的回复已超出当前显示范围，也保留黑色 0-N 标签。
        for(const row of history?.actor===me?summarizeReplyStats(history,true):[]) {
          if(row.count || row.lastIncomingAt || !row.outgoingCount)continue;
          for(const handle of row.handles || [row.handle.toLowerCase()])if(!counts.has(handle))counts.set(handle,row);
        }
      }
      const whiteHandles=new Set();
      try {
        for (const entry of actions?.readWhite(me) || []) whiteHandles.add(entry.handle.toLowerCase());
      } catch {}
      const night=!!root?.querySelector('section.night');
      for (const block of document.querySelectorAll('article[data-testid="tweet"] [data-testid="User-Name"]')) {
        let handle='', target;
        for (const link of block.querySelectorAll('a[href]')) {
          const candidate=profileHandle(link.href).toLowerCase();
          if (!candidate) continue;
          target=[...link.querySelectorAll('span')].find(span=>!span.childElementCount && span.textContent.trim().toLowerCase()===`@${candidate}`);
          if (target) {handle=candidate;break;}
        }
        const row=counts.get(handle),count=row?.count || 0,outgoingCount=row?.outgoingCount || 0;
        let badge=block.querySelector('[data-x-reply-stat-count]');
        updateNewMark(block,handle,me,whiteHandles.has(handle));
        if (!target) {badge?.remove();continue;}
        if (!badge) {
          badge=document.createElement('span');
          badge.style.cssText='display:inline;margin-left:5px;padding:1px 4px;border-radius:4px;font-family:inherit;font-size:12px;line-height:1.2;font-weight:600;white-space:nowrap';
        }
        if (badge.dataset.xReplyStatCount!==handle) badge.dataset.xReplyStatCount=handle;
        if(document.documentElement.hasAttribute('data-x-home-quota')) {
          const article=block.closest('article[data-testid="tweet"]');
          const postPath=article.querySelector('time')?.closest('a')?.pathname;
          const postId=postPath?.match(/\/status\/(\d+)\/?$/)?.[1];
          const key=postId?`${me}/${postId}`:'';
          let decision=key?quotaVisibility.get(key):cardQuotaVisibility.get(article);
          if(!decision || decision.actor!==me || decision.handle!==handle) {
            decision={actor:me,handle,hidden:handle!==me && !hasReplyQuota(count,outgoingCount)};
            if(key)quotaVisibility.set(key,decision);
            else cardQuotaVisibility.set(article,decision);
          }
          badge.toggleAttribute('data-x-over-quota',decision.hidden);
        } else {
          badge.removeAttribute('data-x-over-quota');
        }
        badge.toggleAttribute("data-x-no-history",isHistoryEnabled() && (historicalResponders(history,me).get(handle) || 0)<isHistoryEnabled());
        const empty=!(count || outgoingCount);
        badge.hidden=empty;
        badge.style.display=empty?'none':'inline';
        const text=empty?'0-0条':`${count}${outgoingCount?`-${outgoingCount}`:''}条`;
        if (badge.textContent!==text) badge.textContent=text;
        const stale=!(row?.lastIncomingAt>=Date.now()-10*86400000);
        const color=stale?'rgb(0, 0, 0)':outgoingCount>count?(night?'rgb(255, 125, 141)':'rgb(244, 33, 46)'):outgoingCount===count?(night?'rgb(181, 190, 201)':'rgb(113, 118, 123)'):(night?'rgb(103, 193, 255)':'rgb(29, 155, 240)');
        if (badge.style.color!==color) badge.style.color=color;
        const background=stale?(night?'rgb(217, 224, 233)':'rgb(232, 235, 240)'):outgoingCount>count?'rgba(244, 33, 46, 0.11)':outgoingCount===count?'rgba(128, 144, 159, 0.16)':'rgba(29, 155, 240, 0.13)';
        if(badge.style.backgroundColor!==background)badge.style.backgroundColor=background;
        badge.title=`X助手：他回复我 ${count} 次，我回复他 ${outgoingCount} 次；同一人同一帖计一次${stale?'；最近10天未记录到他回复我（黑色）':''}`;
        if (target.nextSibling!==badge) target.after(badge);
      }
    }
    function refresh() {if(!timer)timer=setTimeout(paint,120);}
    const options={childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['href']};
    const observer=new MutationObserver(records=>{
      // 回复弹窗打开期间以及无关的页面更新不触发整条时间线扫描。
      if (Date.now()<openingReplyUntil || /^\/compose(?:\/|$)/.test(location.pathname)) return;
      const relevant=records.some(record=>{
        const target=record.target.nodeType===1?record.target:record.target.parentElement;
        if(target?.closest('article[data-testid="tweet"],a[data-testid="AppTabBar_Profile_Link"],[role="dialog"]'))return true;
        return [...record.addedNodes,...record.removedNodes].some(node=>node.nodeType===1
          && (node.matches('article[data-testid="tweet"],[role="dialog"],[data-testid^="tweetTextarea_"]')
            || node.querySelector('article[data-testid="tweet"],[role="dialog"],[data-testid^="tweetTextarea_"]')));
      });
      if(relevant)refresh();
    });
    function paint() {
      // 这里只更新次数标记，不隐藏或调整 X 的原生列表行。
      observer.disconnect();
      try {render();} finally {observer.observe(document.body,options);}
    }
    observer.observe(document.body,options);
    const pauseForReply=event=>{
      if(event.type==='keydown' && !['Enter',' '].includes(event.key))return;
      const target=event.target.nodeType===1?event.target:event.target.parentElement;
      if(!target?.closest('[data-testid="reply"]'))return;
      openingReplyUntil=Date.now()+1000;clearTimeout(timer);timer=null;
      clearTimeout(resumeTimer);resumeTimer=setTimeout(()=>{openingReplyUntil=0;refresh();},1000);
    };
    // 捕获阶段让出页面线程，早于 X 的点击处理与弹窗创建。
    for(const type of ['pointerdown','click','keydown'])document.addEventListener(type,pauseForReply,true);
    for(const method of ['pushState','replaceState']) {
      const previous=history[method];
      history[method]=function(...args){const result=previous.apply(this,args);syncQuotaScope();refresh();return result;};
    }
    window.addEventListener('popstate',paint);
    refresh();
    return {refresh,paint,afterReply:()=>{pendingReplyActor=ownHandle();openingReplyUntil=0;refresh();}};
  }

  function installOwnPostUnrepliedFilter(getSnapshot) {
    let timer,context='',enabled=false,rootVerified=false,immediatePending=false;
    const stateKey=actor=>`local.x.own-post-unreplied.v1:${actor}`;
    function loadEnabled(actor) {
      try {return stateStore.get(stateKey(actor))==='true';}
      catch {return false;}
    }
    function saveEnabled(actor) {
      const key=stateKey(actor),value=String(enabled);
      try {stateStore.set(key,value);}
      catch {try {sessionStorage.setItem(key,value);}catch { /* 当前页面仍保持开关状态。 */ }}
    }
    const hiddenArticles=new Set(),hiddenCells=new Set(),relations=new Map();
    const bar=document.createElement('div'),button=document.createElement('button');
    bar.id='x-own-post-reply-filter';bar.style.cssText='display:flex;justify-content:flex-end;padding:10px 16px;border-bottom:1px solid rgba(128,128,128,.2);font-family:inherit';
    button.type='button';button.textContent='仅我未回复';
    window.addEventListener('storage',event=>{
      const actor=ownHandle();
      if (event.key===stateKey(actor)) {enabled=loadEnabled(actor);refresh();}
    });
    button.style.cssText='font-family:inherit;font-size:13px;font-weight:600;line-height:20px;min-height:32px;padding:5px 14px;border:1px solid rgba(128,128,128,.35);border-radius:10px;cursor:pointer;background:transparent;color:inherit;transition:background .15s';
    bar.append(button);
    const style=document.createElement('style');
    style.textContent='article[data-x-own-unreplied-hidden],[data-x-own-unreplied-cell]{display:none!important}#x-own-post-reply-filter button:hover{filter:brightness(.9)}';
    document.head.append(style);
    function restore() {
      for(const node of hiddenArticles)node.removeAttribute('data-x-own-unreplied-hidden');
      for(const node of hiddenCells)node.removeAttribute('data-x-own-unreplied-cell');
      hiddenArticles.clear();hiddenCells.clear();
    }
    function reconcile(current,next,attribute) {
      for(const node of current)if(!next.has(node)){node.removeAttribute(attribute);current.delete(node);}
      for(const node of next){if(!node.hasAttribute(attribute))node.setAttribute(attribute,'');current.add(node);}
    }
    function author(article) {
      const block=article.querySelector('[data-testid="User-Name"]');
      for(const link of block?.querySelectorAll('a[href]') || []) {
        const handle=profileHandle(link.href);if(handle)return handle.toLowerCase();
      }
      return '';
    }
    function threadRoot(node) {
      let fiber=node[Object.keys(node).find(key=>key.startsWith('__reactFiber'))];
      for(let depth=0;fiber && depth<32;depth++,fiber=fiber.return) {
        const props=fiber.memoizedProps || {};
        const id=props.entry?.entryId || props.entryId;
        const match=typeof id==='string'?id.match(/^conversationthread-(\d+)(?:-|$)/):null;
        if(match)return match[1];
      }
      const control=node.querySelector('[role="button"],a,button');
      return control?threadRoot(control):'';
    }
    function relation(article) {
      const link=article.querySelector('time')?.closest('a');
      let id;
      try {id=new URL(link?.href || '',location.origin).pathname.match(/\/status\/(\d+)\/?$/)?.[1];}catch {}
      // X 的每条评论独立渲染，直接从当前卡片的帖子数据读取父评论 ID，不依赖屏幕顺序。
      let fiber=article[Object.keys(article).find(key=>key.startsWith('__reactFiber'))];
      for(let depth=0;fiber && depth<32;depth++,fiber=fiber.return) {
        const tweet=fiber.memoizedProps?.tweet,legacy=tweet?.legacy || tweet;
        const tweetId=tweet?.rest_id || legacy?.id_str;
        if(/^\d+$/.test(tweetId || '') && (!id || tweetId===id))return {id:tweetId,parentId:legacy?.in_reply_to_status_id_str || ''};
      }
      return id?{id,parentId:relations.get(id)?.parentId || ''}:null;
    }
    function render() {
      const actor=ownHandle(),match=location.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)\/?$/);
      // X opens the reply composer on a temporary route over the existing thread.
      if (context && actor && context.startsWith(actor+'/')
        && /^\/(?:compose\/)?post\/?$/.test(location.pathname)) return;
      const next=match && match[1].toLowerCase()===actor?`${actor}/${match[2]}`:'';
      if(next!==context){restore();bar.remove();relations.clear();rootVerified=false;context=next;enabled=loadEnabled(actor);}
      if(!context)return;
      // 关闭时不参与 X 的评论/计数更新；只在按钮首次挂载或切换开关时处理页面。
      if(!enabled && bar.isConnected && button.getAttribute('aria-pressed')==='false' && !hiddenArticles.size && !hiddenCells.size)return;
      if(document.querySelector('[role="dialog"] [data-testid^="tweetTextarea_"]'))return;
      const main=document.querySelector('[data-testid="primaryColumn"]');if(!main)return;
      const articles=[...main.querySelectorAll('article[data-testid="tweet"]')].filter(node=>!node.closest('[role="dialog"]'));
      const root=articles.find(article=>author(article)===actor && [...article.querySelectorAll('a[href]')].some(link=>{
        try {return new URL(link.href,location.origin).pathname===`/${match[1]}/status/${match[2]}`;}catch{return false;}
      }));
      if(root)rootVerified=true;
      if(!rootVerified){bar.remove();return;}
      if(root && root.nextSibling!==bar)root.after(bar);
      button.setAttribute('aria-pressed',String(enabled));
      button.style.background=enabled?'#614be5':'transparent';
      if(enabled)button.style.color='white';
      else if(root)button.style.color=getComputedStyle(root).color;
      button.title='按回复统计当前时间范围筛选作者：仅保留“我回复他”为0的人；已隐藏评论的下级回复一起隐藏，主帖保留。点击切换。';
      if(!enabled){restore();return;}
      const snapshot=getSnapshot(),rows=snapshot?.actor===actor?summarizeReplyStats(snapshot,true):[];
      const replied=new Set(rows.filter(row=>row.outgoingCount>0).flatMap(row=>row.handles || [row.handle.toLowerCase()]));
      for(const event of snapshot?.actor===actor?snapshot.events || []:[]) {
        if(!relations.has(event.replyId))relations.set(event.replyId,{parentId:event.postId,handle:event.author.toLowerCase()});
      }
      const articleIds=new Map();
      for(const article of articles) {
        const info=relation(article);
        if(info){relations.set(info.id,{parentId:info.parentId,handle:author(article)});articleIds.set(article,info.id);}
      }
      const hiddenIds=new Set(),children=new Map();
      for(const [id,info] of relations) {
        if(id!==match[2] && info.handle!==actor && replied.has(info.handle))hiddenIds.add(id);
        if(info.parentId){if(!children.has(info.parentId))children.set(info.parentId,[]);children.get(info.parentId).push(id);}
      }
      const pending=[...hiddenIds];
      for(let index=0;index<pending.length;index++)for(const child of children.get(pending[index]) || []) {
        if(child!==match[2] && !hiddenIds.has(child)){hiddenIds.add(child);pending.push(child);}
      }
      const nextArticles=new Set(),nextCells=new Set();
      for(const article of articles) {
        const handle=author(article);
        if(article===root || !(hiddenIds.has(articleIds.get(article)) || (handle && handle!==actor && replied.has(handle))))continue;
        nextArticles.add(article);
      }
      for(const article of nextArticles) {
        const cell=article.closest('[data-testid="cellInnerDiv"]');
        if(cell && !cell.contains(root) && [...cell.querySelectorAll('article[data-testid="tweet"]')].every(node=>nextArticles.has(node))) {
          nextCells.add(cell);
        }
      }
      // X 将“显示回复”等分支入口作为独立列表项渲染，用所属 thread ID 一起过滤。
      for(const cell of main.querySelectorAll('[data-testid="cellInnerDiv"]')) {
        if(cell.contains(root) || cell.querySelector('article[data-testid="tweet"]'))continue;
        if(hiddenIds.has(threadRoot(cell))) {
          nextCells.add(cell);
        }
      }
      reconcile(hiddenArticles,nextArticles,'data-x-own-unreplied-hidden');
      reconcile(hiddenCells,nextCells,'data-x-own-unreplied-cell');
    }
    function paint() {clearTimeout(timer);timer=null;observer.disconnect();try{render();}finally{observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['href']});}}
    function refresh() {if(!timer)timer=setTimeout(paint,100);}
    function refreshBeforePaint() {
      if(immediatePending)return;
      immediatePending=true;
      queueMicrotask(()=>{immediatePending=false;paint();});
    }
    const observer=new MutationObserver(records=>{
      if(!context && !/^\/[^/]+\/status\/\d+\/?$/.test(location.pathname))return;
      if(!enabled && bar.isConnected)return;
      if(records.some(record=>{
        const target=record.target.nodeType===1?record.target:record.target.parentElement;
        if(target?.closest('#x-own-post-reply-filter'))return false;
        if(target?.closest('article[data-testid="tweet"],[role="dialog"],[data-testid="cellInnerDiv"]'))return true;
        return [...record.addedNodes,...record.removedNodes].some(node=>node.nodeType===1 &&
          (node.matches('article,[role="dialog"],[data-testid="cellInnerDiv"]') || node.querySelector('article,[role="dialog"],[data-testid="cellInnerDiv"]')));
      }))refreshBeforePaint();
    });
    button.onclick=()=>{enabled=!enabled;saveEnabled(ownHandle());paint();};
    for(const method of ['pushState','replaceState']) {
      const previous=history[method];history[method]=function(...args){const value=previous.apply(this,args);refresh();return value;};
    }
    window.addEventListener('popstate',refresh);paint();
    return {refresh};
  }

  function installReplyStatistics() {
    // 查询标识/开关来自 X 实际页面；页面后续发出同类请求时自动更新，登录信息仅留在内存。
    const templates = {"profile":{"path":"/i/api/graphql/ZFKu1DFS63hgrkLzR3Hsdw/UserOriginalsTimeline","variables":{"count":20,"includePromotedContent":true,"withQuickPromoteEligibilityTweetFields":true,"withVoice":true},"features":{"rweb_video_screen_enabled":false,"rweb_cashtags_enabled":true,"profile_label_improvements_pcf_label_in_post_enabled":true,"responsive_web_profile_redirect_enabled":true,"rweb_tipjar_consumption_enabled":false,"verified_phone_label_enabled":false,"creator_subscriptions_tweet_preview_api_enabled":true,"responsive_web_graphql_timeline_navigation_enabled":true,"premium_content_api_read_enabled":false,"communities_web_enable_tweet_community_results_fetch":true,"c9s_tweet_anatomy_moderator_badge_enabled":true,"responsive_web_grok_analyze_button_fetch_trends_enabled":false,"responsive_web_grok_analyze_post_followups_enabled":true,"rweb_cashtags_composer_attachment_enabled":true,"responsive_web_jetfuel_frame":true,"rweb_sports_post_context_enabled":true,"x_elections_post_context_enabled":true,"responsive_web_grok_share_attachment_enabled":true,"responsive_web_grok_annotations_enabled":true,"articles_preview_enabled":true,"responsive_web_edit_tweet_api_enabled":true,"rweb_conversational_replies_downvote_enabled":false,"graphql_is_translatable_rweb_tweet_is_translatable_enabled":true,"view_counts_everywhere_api_enabled":true,"longform_notetweets_consumption_enabled":true,"responsive_web_twitter_article_tweet_consumption_enabled":true,"content_disclosure_indicator_enabled":true,"content_disclosure_ai_generated_indicator_enabled":true,"responsive_web_grok_show_grok_translated_post":true,"responsive_web_grok_analysis_button_from_backend":true,"post_ctas_fetch_enabled":false,"freedom_of_speech_not_reach_fetch_enabled":true,"standardized_nudges_misinfo":true,"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled":true,"longform_notetweets_rich_text_read_enabled":true,"longform_notetweets_inline_media_enabled":false,"responsive_web_nested_quote_preview_enabled":true,"responsive_web_grok_image_annotation_enabled":true,"responsive_web_grok_imagine_annotation_enabled":true,"responsive_web_made_on_x_label_enabled":false,"responsive_web_grok_community_note_auto_translation_is_enabled":true,"responsive_web_enhance_cards_enabled":false},"fieldToggles":{"withPayments":false,"withArticlePlainText":false}},"detail":{"path":"/i/api/graphql/dQDdKtt882nl-Km98FJGSQ/TweetDetail","variables":{"referrer":"me","with_rux_injections":false,"rankingMode":"Relevance","includePromotedContent":true,"withCommunity":true,"withQuickPromoteEligibilityTweetFields":true,"withBirdwatchNotes":true,"withVoice":true},"features":{"rweb_video_screen_enabled":false,"rweb_cashtags_enabled":true,"profile_label_improvements_pcf_label_in_post_enabled":true,"responsive_web_profile_redirect_enabled":true,"rweb_tipjar_consumption_enabled":false,"verified_phone_label_enabled":false,"creator_subscriptions_tweet_preview_api_enabled":true,"responsive_web_graphql_timeline_navigation_enabled":true,"premium_content_api_read_enabled":false,"communities_web_enable_tweet_community_results_fetch":true,"c9s_tweet_anatomy_moderator_badge_enabled":true,"responsive_web_grok_analyze_button_fetch_trends_enabled":false,"responsive_web_grok_analyze_post_followups_enabled":true,"rweb_cashtags_composer_attachment_enabled":true,"responsive_web_jetfuel_frame":true,"rweb_sports_post_context_enabled":true,"x_elections_post_context_enabled":true,"responsive_web_grok_share_attachment_enabled":true,"responsive_web_grok_annotations_enabled":true,"articles_preview_enabled":true,"responsive_web_edit_tweet_api_enabled":true,"rweb_conversational_replies_downvote_enabled":false,"graphql_is_translatable_rweb_tweet_is_translatable_enabled":true,"view_counts_everywhere_api_enabled":true,"longform_notetweets_consumption_enabled":true,"responsive_web_twitter_article_tweet_consumption_enabled":true,"content_disclosure_indicator_enabled":true,"content_disclosure_ai_generated_indicator_enabled":true,"responsive_web_grok_show_grok_translated_post":true,"responsive_web_grok_analysis_button_from_backend":true,"post_ctas_fetch_enabled":false,"freedom_of_speech_not_reach_fetch_enabled":true,"standardized_nudges_misinfo":true,"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled":true,"longform_notetweets_rich_text_read_enabled":true,"longform_notetweets_inline_media_enabled":false,"responsive_web_nested_quote_preview_enabled":true,"responsive_web_grok_image_annotation_enabled":true,"responsive_web_grok_imagine_annotation_enabled":true,"responsive_web_made_on_x_label_enabled":false,"responsive_web_grok_community_note_auto_translation_is_enabled":true,"responsive_web_enhance_cards_enabled":false},"fieldToggles":{"withPayments":false,"withDmBlocks":false,"withArticleRichContentState":true,"withArticlePlainText":false,"withArticleSummaryText":true,"withArticleVoiceOver":true,"withGrokAnalyze":false,"withDisallowedReplyControls":false}},"user":{"path":"/i/api/graphql/AMIBMjtxEEATh4z8V9GtRg/UserByScreenName","variables":{"withGrokTranslatedBio":true},"features":{"hidden_profile_subscriptions_enabled":true,"profile_label_improvements_pcf_label_in_post_enabled":true,"responsive_web_profile_redirect_enabled":true,"rweb_tipjar_consumption_enabled":false,"verified_phone_label_enabled":false,"subscriptions_verification_info_is_identity_verified_enabled":true,"subscriptions_verification_info_verified_since_enabled":true,"highlights_tweets_tab_ui_enabled":true,"responsive_web_twitter_article_notes_tab_enabled":true,"subscriptions_feature_can_gift_premium":false,"creator_subscriptions_tweet_preview_api_enabled":true,"responsive_web_graphql_timeline_navigation_enabled":true},"fieldToggles":{"withPayments":false,"withAuxiliaryUserLabels":true}}};
    const operation = path => /\/(UserTweetsAndReplies|UserRepliesTimeline)$/.test(path) ? 'replies'
      : /\/(UserTweets|UserOriginalsTimeline)$/.test(path) ? 'profile'
      : path.endsWith('/TweetDetail') ? 'detail' : path.endsWith('/UserByScreenName') ? 'user' : '';
    let bearer = '', active = false, controller, taskActor = '', taskPath = '', requests = 0, nextRequestAt = 0;
    let panel, snapshot, snapshotActor = '', wasOwnProfile = false, countBadges, ownPostFilter;
    const liveRelationships=new Map();
    let settings={hours:24,all:false,onlyMarked:false,onlyRecent:false,timelineHours:1}, cachedView, viewEvents, viewOutgoingEvents, viewProfiles, viewActor, viewToken, lastViewMinute=-1;
    let activitySaveTimer;
    const archive=typeof indexedDB==='undefined'?null:createReplyStatsArchive();
    let archivePending=Promise.resolve();
    const homeArchives=new Map(), archiveReads=new Map();
    let hydratedSnapshot=null;
    function loadArchive(actor) {
      if(!archiveReads.has(actor))archiveReads.set(actor,archive.load(actor).finally(()=>archiveReads.delete(actor)));
      return archiveReads.get(actor);
    }
    // Prefetch only. homeFilterAccount still verifies the active account before using data.
    const prefetchKey='x-home-prefetch-account';
    let initialRead=null;
    if(archive && location.pathname==='/home') {
      try {
        const hint=JSON.parse(sessionStorage.getItem(prefetchKey)||'null');
        if(hint?.id && hint.id===sessionUserId() && HANDLE.test(hint.actor)) {
          const read=loadArchive(hint.actor);
          initialRead={actor:hint.actor,read};
          homeArchives.set(hint.actor,read);
          read.catch(()=>{initialRead=null;homeArchives.delete(hint.actor);});
        }
      } catch {}
      void prepareHomeData().catch(()=>{});
    }
    async function prepareHomeData() {
      await stateStore.ready;
      const actor=homeFilterAccount();
      if (!archive || !actor) return; // A cached promise must still be awaited.
      if (!homeArchives.has(actor)) homeArchives.set(actor,loadArchive(actor).catch(error=>{homeArchives.delete(actor);throw error;}));
      try {sessionStorage.setItem(prefetchKey,JSON.stringify({id:sessionUserId(),actor}));}catch {}
      const stored=await homeArchives.get(actor);
      homeArchives.set(actor,stored);
    }
    let outgoingSaveTimer;
    const pendingOutgoingSaves=new Map(),summaryRows=new Map();
    let activitySort='none';let sortKey='lastActiveAt';
    const requestedMutes=new Map();
    let mutedActor='', mutedHandles=new Set(), mutedIds=new Set(), muteSyncStatus='', muteSyncVersion=0;
    const mutedKey=actor=>'local.x.reply-stats.muted.v1:'+actor;
    function readMutedAccounts(actor) {
      try {return JSON.parse(stateStore.get(mutedKey(actor)) || '{}') || {};}
      catch {return {};}
    }
    function useMutedAccounts(saved) {
      mutedHandles=new Set(Object.keys(saved).filter(key=>key.startsWith('handle:')).map(key=>key.slice(7)));
      mutedIds=new Set(Object.keys(saved).filter(key=>key.startsWith('id:')).map(key=>key.slice(3)));
    }
    function rememberMutedAccount(actor,handle,id) {
      const saved=readMutedAccounts(actor);
      saved['handle:'+handle.toLowerCase()]=true;
      if (id) saved['id:'+id]=true;
      return stateStore.set(mutedKey(actor),JSON.stringify(saved));
    }
    const muteListTemplate={path:'/i/api/graphql/1heSSJ80TWeDGtoR7-X-iA/MutedAccounts',features:{"rweb_video_screen_enabled":false,"rweb_cashtags_enabled":true,"profile_label_improvements_pcf_label_in_post_enabled":true,"responsive_web_profile_redirect_enabled":true,"rweb_tipjar_consumption_enabled":false,"verified_phone_label_enabled":false,"creator_subscriptions_tweet_preview_api_enabled":true,"responsive_web_graphql_timeline_navigation_enabled":true,"premium_content_api_read_enabled":false,"communities_web_enable_tweet_community_results_fetch":true,"c9s_tweet_anatomy_moderator_badge_enabled":true,"responsive_web_grok_analyze_button_fetch_trends_enabled":false,"responsive_web_grok_analyze_post_followups_enabled":true,"rweb_cashtags_composer_attachment_enabled":true,"responsive_web_jetfuel_frame":true,"rweb_sports_post_context_enabled":true,"x_elections_post_context_enabled":true,"responsive_web_grok_share_attachment_enabled":true,"responsive_web_grok_annotations_enabled":true,"articles_preview_enabled":true,"responsive_web_edit_tweet_api_enabled":true,"rweb_conversational_replies_downvote_enabled":false,"graphql_is_translatable_rweb_tweet_is_translatable_enabled":true,"view_counts_everywhere_api_enabled":true,"longform_notetweets_consumption_enabled":true,"responsive_web_twitter_article_tweet_consumption_enabled":true,"content_disclosure_indicator_enabled":true,"content_disclosure_ai_generated_indicator_enabled":true,"responsive_web_grok_show_grok_translated_post":true,"responsive_web_grok_analysis_button_from_backend":true,"post_ctas_fetch_enabled":false,"freedom_of_speech_not_reach_fetch_enabled":true,"standardized_nudges_misinfo":true,"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled":true,"longform_notetweets_rich_text_read_enabled":true,"longform_notetweets_inline_media_enabled":false,"responsive_web_nested_quote_preview_enabled":true,"responsive_web_grok_image_annotation_enabled":true,"responsive_web_grok_imagine_annotation_enabled":true,"responsive_web_made_on_x_label_enabled":false,"responsive_web_grok_community_note_auto_translation_is_enabled":true,"responsive_web_enhance_cards_enabled":false}};
    let muteTemplate=muteListTemplate;
    async function loadMutedAccounts(actor) {
      if (!HANDLE.test(actor) || ownHandle()!==actor || (mutedActor===actor && muteSyncStatus)) return;
      const csrf=document.cookie.split(';').map(value=>value.trim()).find(value=>value.startsWith('ct0='))?.slice(4);
      if (!bearer || !csrf) return;
      mutedActor=actor;muteSyncStatus='loading';useMutedAccounts({});
      const version=++muteSyncVersion;
      await stateStore.ready;
      if (version!==muteSyncVersion || ownHandle()!==actor) return;
      const saved=readMutedAccounts(actor);
      useMutedAccounts(saved);
      if (saved.synced===true) {muteSyncStatus='ready';paint();return;}
      const controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),20000);
      const handles=new Set(),ids=new Set(),visited=new Set();
      let cursor;
      try {
        for (;;) {
          if (ownHandle()!==actor || version!==muteSyncVersion) return;
          const url=new URL(muteTemplate.path,location.origin);
          url.searchParams.set('variables',JSON.stringify({count:20,includePromotedContent:false,...(cursor?{cursor}:{})}));
          url.searchParams.set('features',JSON.stringify(muteTemplate.features));
          const response=await originalFetch.call(window,url.href,{
            method:'GET',credentials:'same-origin',signal:controller.signal,
            headers:{authorization:bearer,'x-csrf-token':decodeURIComponent(csrf),'x-twitter-auth-type':'OAuth2Session','x-twitter-active-user':'yes'}
          });
          if (!response.ok) throw new Error('HTTP '+response.status);
          const data=await response.json(), instructions=data?.data?.viewer?.muting_timeline?.timeline?.instructions;
          if (data?.errors?.length || !Array.isArray(instructions)) throw new Error('X 未返回可识别的静音名单');
          let next;
          for (const instruction of instructions) for (const entry of instruction.entries || [instruction.entry]) {
            const content=entry?.content, user=content?.itemContent?.user_results?.result;
            if (content?.cursorType==='Bottom') next=content.value;
            const handle=user?.core?.screen_name || user?.legacy?.screen_name;
            if (HANDLE.test(handle || '')) handles.add(handle.toLowerCase());
            if (/^\d+$/.test(user?.rest_id || '')) ids.add(user.rest_id);
          }
          if (!next || instructions.some(item=>item.type==='TimelineTerminateTimeline' && item.direction==='Bottom')) break;
          if (visited.has(next)) throw new Error('X 返回了重复分页');
          visited.add(next);cursor=next;
        }
        if (version!==muteSyncVersion || ownHandle()!==actor) return;
        const merged=readMutedAccounts(actor);
        merged.synced=true;
        for (const handle of handles) merged['handle:'+handle]=true;
        for (const id of ids) merged['id:'+id]=true;
        if (!await stateStore.set(mutedKey(actor),JSON.stringify(merged))) throw new Error('静音名单保存失败');
        if (version!==muteSyncVersion || ownHandle()!==actor) return;
        useMutedAccounts(readMutedAccounts(actor));muteSyncStatus='ready';
      } catch(error) {
        if (version!==muteSyncVersion || ownHandle()!==actor) return;
        mutedHandles=handles;mutedIds=ids;muteSyncStatus='error';
        uiMessage='静音状态未同步完整，重新勾选「仅未回复我」可重试。';
      } finally {
        clearTimeout(timeout);
        if (version===muteSyncVersion && ownHandle()===actor) paint();
      }
    }
    async function muteAccount(button, row, actor) {
      const handle=row.handle, target=handle.toLowerCase(), key=actor+'/'+target;
      if (!onlyNotRepliedMe || row.count!==0 || !HANDLE.test(actor) || ownHandle()!==actor
        || !HANDLE.test(handle) || target===actor || requestedMutes.has(key)) return;
      const csrf=document.cookie.split(';').map(value=>value.trim()).find(value=>value.startsWith('ct0='))?.slice(4);
      if (!bearer || !csrf) {uiMessage='尚未读取到 X 登录请求，请刷新页面后再试。';paint();return;}
      requestedMutes.set(key,false);
      button.disabled=true;button.textContent='静音中';
      const controller=new AbortController(), timeout=setTimeout(()=>controller.abort(),15000);
      try {
        const targetId=/^\d+$/.test(row.authorId || '') ? row.authorId : '';
        const fields=targetId ? {user_id:targetId} : {screen_name:handle};
        const response=await originalFetch.call(window,'/i/api/1.1/mutes/users/create.json',{
          method:'POST',credentials:'same-origin',signal:controller.signal,
          headers:{authorization:bearer,'x-csrf-token':decodeURIComponent(csrf),'x-twitter-auth-type':'OAuth2Session','x-twitter-active-user':'yes'},
          body:new URLSearchParams(fields)
        });
        if (!response.ok) throw new Error('X 返回 HTTP '+response.status);
        const data=await response.json();
        const user=data?.data?.user?.result || data?.data?.user || data?.user || data;
        const reportedId=user?.id_str || user?.rest_id || (typeof user?.id==='string'?user.id:'');
        const reportedHandle=user?.core?.screen_name || user?.legacy?.screen_name || user?.screen_name;
        // 静音成功响应的用户资料可能仍带有操作前的关系快照。
        if (ownHandle()!==actor || !data || typeof data!=='object' || Array.isArray(data)
          || data.errors?.length || data.error || data.success===false
          || (targetId && /^\d+$/.test(reportedId) && reportedId!==targetId)
          || (!targetId && reportedHandle && reportedHandle.toLowerCase()!==target)) {
          throw new Error('X 未确认静音结果');
        }
        requestedMutes.set(key,true);
        const saved=await rememberMutedAccount(actor,target,targetId || reportedId);
        if (!saved) {uiMessage='已在 X 静音 @'+handle+'，本地状态保存失败。';return;}
        if (mutedActor===actor) useMutedAccounts(readMutedAccounts(actor));
        uiMessage='已在 X 静音 @'+handle+'。';
      } catch(error) {
        requestedMutes.delete(key);
        uiMessage='静音未确认。'+(error.name==='AbortError'?'请求超时':error.message)+'，可在 X 的静音名单核对。';
      } finally {clearTimeout(timeout);paint();}
    }
    let replySync;
    try {replySync=new BroadcastChannel('local.x.reply-stats.outgoing.v1');} catch {}
    function mergeRemoteOutgoing(actor,events) {
      if(!panel || actor!==ownHandle() || actor!==snapshot?.actor || !events.length)return;
      snapshot={...snapshot,outgoingEvents:mergeOutgoingReplyStatsEvents([...(snapshot.outgoingEvents || []),...events])};
      paint();
    }
    replySync?.addEventListener('message',({data})=>{
      const event=data?.event;
      if(event && /^\d+$/.test(event.replyId) && HANDLE.test(event.author || '')
        && Number.isFinite(event.repliedAt) && isOutgoingRootReply(event))mergeRemoteOutgoing(data.actor,[event]);
    });
    let detailEvents=[],detailsWereOpen=false;
    let onlyUnreplied=false,onlyNotRepliedMe=false;
    let uiMessage = '';
    const key = actor => `local.x.reply-stats.v1:${actor}`;
    const outgoingKey=actor=>`local.x.reply-stats.outgoing.v1:${actor}`;
    const settingsKey=actor=>`local.x.reply-stats.filter.v1:${actor}`;
    const uiFilterKey=actor=>`local.x.reply-stats.ui-filter.v1:${actor}`;
    function restoreUiFilter(actor) {
      try {const value=JSON.parse(stateStore.get(uiFilterKey(actor)) || 'null');onlyUnreplied=value?.onlyUnreplied===true;onlyNotRepliedMe=!onlyUnreplied && value?.onlyNotRepliedMe===true;} catch {onlyUnreplied=false;onlyNotRepliedMe=false;}
      if(panel)panel.querySelector('#rs-list-filter').value=onlyUnreplied?'outgoing':onlyNotRepliedMe?'incoming':'all';
    }
    const homeAccountsKey='local.x.reply-stats.accounts.v1';
    let homeAccountId='',homeAccountHandle='';
    function sessionUserId() {
      try {const value=document.cookie.split(';').map(item=>item.trim()).find(item=>item.startsWith('twid='));
        return decodeURIComponent(value?.slice(5) || '').match(/^u=(\d+)$/)?.[1] || '';
      } catch {return '';}
    }
    function rememberHomeAccount(actor,id=sessionUserId()) {
      if(!id || !HANDLE.test(actor))return;
      homeAccountId=id;homeAccountHandle=actor;
      try {const accounts=JSON.parse(stateStore.get(homeAccountsKey) || '{}');
        if(accounts[id]!==actor){accounts[id]=actor;stateStore.set(homeAccountsKey,JSON.stringify(accounts));}
      } catch { /* 缓存失败仍可使用当前页面核验的账号。 */ }
    }
    function homeFilterAccount() {
      const actor=ownHandle();
      if(HANDLE.test(actor)){rememberHomeAccount(actor);return actor;}
      const id=sessionUserId();if(!id)return '';
      if(id===homeAccountId && HANDLE.test(homeAccountHandle))return homeAccountHandle;
      try {
        const accounts=JSON.parse(stateStore.get(homeAccountsKey) || '{}');
        if(HANDLE.test(accounts[id] || '')){homeAccountId=id;homeAccountHandle=accounts[id];return accounts[id];}
        // 兼容旧版缓存：只接受本人帖子中已核实的用户 ID，不使用“上次账号”猜测。
        for(let index=0;index<localStorage.length;index++) {
          const name=localStorage.key(index);if(!name?.startsWith('local.x.reply-stats.v1:'))continue;
          const saved=JSON.parse(localStorage.getItem(name) || 'null');
          if(HANDLE.test(saved?.actor || '') && saved?.posts?.some(post=>post.authorId===id && post.author?.toLowerCase()===saved.actor)) {
            rememberHomeAccount(saved.actor,id);return saved.actor;
          }
        }
      } catch { /* 未核实的会话不能套用其他账号的筛选记录。 */ }
      return '';
    }
    function visibleSnapshot() {
      const minute=Math.floor(Date.now()/60000), token=`${settings.hours}/${settings.all}/${minute}`;
      if (snapshot?.events!==viewEvents || snapshot?.outgoingEvents!==viewOutgoingEvents || snapshot?.userProfiles!==viewProfiles || snapshot?.actor!==viewActor || token!==viewToken) {
        viewProfiles=snapshot?.userProfiles;
        viewEvents=snapshot?.events;viewOutgoingEvents=snapshot?.outgoingEvents;viewActor=snapshot?.actor;viewToken=token;
        cachedView=filterReplyStats(snapshot,settings.all?null:settings.hours);
        if(cachedView)visibleSummaries.set(cachedView,null);
      }
      return cachedView;
    }
    function observe(url, headers) {
      try {
        const parsed = new URL(url,location.origin);
        if (parsed.origin !== location.origin || !parsed.pathname.startsWith('/i/api/')) return;
        const authorization = new Headers(headers).get('authorization');
        if (/^Bearer\s+\S+$/i.test(authorization || '')) bearer = authorization;
        if (parsed.pathname.endsWith('/MutedAccounts')) muteTemplate={path:parsed.pathname,features:JSON.parse(parsed.searchParams.get('features') || '{}')};
        const kind = operation(parsed.pathname);
        if (!kind) return;
        const variables = JSON.parse(parsed.searchParams.get('variables') || '{}');
        for (const name of ['userId','focalTweetId','screen_name','cursor']) delete variables[name];
        templates[kind] = {path:parsed.pathname,variables,
          features:JSON.parse(parsed.searchParams.get('features') || '{}'),
          fieldToggles:JSON.parse(parsed.searchParams.get('fieldToggles') || '{}')};
      } catch { /* 只观察本页原请求，不阻碍 X。 */ }
    }
    const originalFetch = window.fetch;
    function followAction(url,method) {
      try {
        const parsed=new URL(String(url),location.origin);
        if(!/^POST$/i.test(method || '') || !(parsed.origin===location.origin || ['api.x.com','api.twitter.com'].includes(parsed.hostname)))return '';
        const match=parsed.pathname.match(/^(?:\/i\/api)?\/1\.1\/(friendships|blocks)\/(create|destroy)\.json$/);
        return match ? (match[1]==='blocks'?'block-':'') + match[2] : '';
      } catch {return '';}
    }
    function observeFollowResult(data,action,actor) {
      if(!actor || actor!==ownHandle() || data?.errors?.length || data?.error)return;
      const user=data?.user || data,handle=user?.core?.screen_name || user?.legacy?.screen_name || user?.screen_name;
      const reportedFollowing=booleanField(user?.relationship_perspectives?.following,user?.legacy?.following,user?.following);
      if(!HANDLE.test(handle || '') || !/^\d+$/.test(String(user?.rest_id || user?.id_str || user?.id || '')))return;
      if(action.startsWith('block-')) {
        rememberBlocked(actor,handle,action==='block-create');
        return;
      }
      if(action==='create' && (user?.follow_request_sent===true || user?.legacy?.follow_request_sent===true
        || (booleanField(user?.protected,user?.legacy?.protected)===true && reportedFollowing!==true)))return;
      // 该端点成功响应可能带有操作前的 following 快照；以成功操作为准，待审批请求除外。
      const following=action==='create';
      const followedBy=booleanField(user?.relationship_perspectives?.followed_by,user?.legacy?.followed_by,user?.followed_by);
      const key=`${actor}/${handle.toLowerCase()}`;
      liveRelationships.set(key,{...liveRelationships.get(key),following,...(typeof followedBy==='boolean'?{followedBy}:{})});
      countBadges?.refresh();
    }
    function observePublicActivity(data,url,actor) {
      if(!actor || ownHandle()!==actor || snapshot?.actor!==actor || data?.errors?.length)return;
      const operation=String(url).split('?')[0].split('/').pop();
      const kind=operation==='TweetDetail'?'detail':/^Home(?:Latest)?Timeline$/.test(operation)?'home':'profile';
      try {
        const batch=readReplyStatsTimeline(data,kind);
        if(observeReplyStatsPeople(snapshot,batch.tweets) && !active && !activitySaveTimer) {
          activitySaveTimer=setTimeout(()=>{activitySaveTimer=null;save();paint();},800);
        }
      } catch { /* 只使用成功识别的公开帖子，不影响原页面。 */ }
    }
    const isActivityRequest=url=>{
      try {const parsed=new URL(String(url),location.origin);return parsed.origin===location.origin && /\/graphql\/[^/]+\/(?:TweetDetail|HomeTimeline|HomeLatestTimeline|UserTweets|UserTweetsAndReplies|UserOriginalsTimeline)$/.test(parsed.pathname);} catch {return false;}
    };
    window.fetch = function (...args) {
      const input = args[0];
      const url=typeof input === 'string' || input instanceof URL ? input : input?.url;
      observe(url, args[1]?.headers || input?.headers);
      const actor=ownHandle(),watch=isCreateReplyRequest(url,args[1]?.method || input?.method);
      const follow=followAction(url,args[1]?.method || input?.method);
      const home=isHomeTimelineRequest(url);
      let body;
      if (watch || home) {
        try {body=(args[1]?.body!==undefined?Promise.resolve(args[1].body):input?.clone?.().text())?.catch(()=>null);} catch { /* 不影响原请求。 */ }
      }
      const request=originalFetch.apply(this,args);
      if(follow)request.then(async response=>{
        if(response.ok)observeFollowResult(await response.clone().json(),follow,actor);
      }).catch(()=>{});
      if(!active && isActivityRequest(url))request.then(async response=>{
        if(response.ok)observePublicActivity(await response.clone().json(),url,actor);
      }).catch(()=>{});
      if (watch) request.then(async response=>{
        if (!response.ok) return;
        const data=await response.clone().json();
        let variables;
        try {variables=JSON.parse(await body)?.variables;} catch {return;}
        recordOutgoingReply(data,actor,variables);
      }).catch(()=>{ /* 失败或未明确成功的回复不计数、不重试。 */ });
      if(home)return request.then(async response=>{
        if(!response.ok)return response;
        try {
          const original=await response.clone().json(),filtered=await completeHomeTimeline(original,{url:String(url),
            method:args[1]?.method || input?.method || 'GET',headers:args[1]?.headers || input?.headers,body,signal:args[1]?.signal || input?.signal});
          if(filtered===original)return response;
          const headers=new Headers(response.headers);headers.delete('content-length');headers.delete('content-encoding');
          const result=new Response(JSON.stringify(filtered),{status:response.status,statusText:response.statusText,headers});
          Object.defineProperty(result,'url',{value:response.url});return result;
        } catch {return response;}
      });
      return request;
    };
    const open = XMLHttpRequest.prototype.open, setHeader = XMLHttpRequest.prototype.setRequestHeader;
    const urls = new WeakMap(), replyRequests=new WeakMap(),homeRequests=new WeakMap(),homeHeaders=new WeakMap(),homeMethods=new WeakMap(),homeLoads=new WeakMap(),homeVersions=new WeakMap();
    XMLHttpRequest.prototype.open = function (...args) {urls.set(this,args[1]);observe(args[1]);return open.apply(this,args);};
    XMLHttpRequest.prototype.setRequestHeader = function (name,value) {
      if (name.toLowerCase() === 'authorization') observe(urls.get(this),{[name]:value});
      const result=setHeader.call(this,name,value);homeHeaders.get(this)?.append(name,value);return result;
    };
    const send=XMLHttpRequest.prototype.send;
    // 原生 XHR 回复同样只观察成功响应，不改请求及其返回值。
    const replyOpen=XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open=function(...args){homeLoads.get(this)?.cancel();homeVersions.set(this,(homeVersions.get(this)||0)+1);replyRequests.set(this,isCreateReplyRequest(args[1],args[0]));homeRequests.set(this,isHomeTimelineRequest(args[1]));homeHeaders.set(this,new Headers());homeMethods.set(this,args[0]);
      const result=replyOpen.apply(this,args);
      if(homeRequests.get(this) && args[2]!==false) {
        // Register before application listeners and overlap archive reads with the network.
        prepareHomeXhr(this);
        void prepareHomeData().catch(()=>homePagingNote('回复历史加载失败，首页返回时将重试。'));
      }
      return result;
    };
    XMLHttpRequest.prototype.send=function(...args){
      const follow=followAction(urls.get(this),homeMethods.get(this));
      if(follow) {
        const actor=ownHandle();
        this.addEventListener('load',()=>{
          if(this.status<200 || this.status>=300)return;
          try {observeFollowResult(this.responseType==='json'?this.response:JSON.parse(this.responseText),follow,actor);}catch {}
        },{once:true});
      }
      if(isActivityRequest(urls.get(this))) {
        const actor=ownHandle(),url=urls.get(this);
        this.addEventListener('load',()=>{
          if(this.status<200 || this.status>=300)return;
          try {observePublicActivity(this.responseType==='json'?this.response:JSON.parse(this.responseText),url,actor);} catch {}
        },{once:true});
      }
      const pendingHome=homeLoads.get(this);
      if(pendingHome){pendingHome.body=args[0];pendingHome.start=performance.now();}
      if(replyRequests.get(this)) {
        const actor=ownHandle();let variables;
        try {variables=JSON.parse(args[0])?.variables;} catch { /* 未知请求不计数。 */ }
        this.addEventListener('load',()=>{
          if(this.status<200 || this.status>=300) return;
          try {recordOutgoingReply(this.responseType==='json'?this.response:JSON.parse(this.responseText),actor,variables);} catch { /* 不影响 X 页面。 */ }
        },{once:true});
      }
      return send.apply(this,args);
    };
    function isCreateReplyRequest(url,method) {
      try {const parsed=new URL(url,location.origin);return parsed.origin===location.origin && /^POST$/i.test(method || '')
        && /^\/i\/api\/graphql\/[^/]+\/CreateTweet$/.test(parsed.pathname);} catch {return false;}
    }
    function isHomeTimelineRequest(url) {
      try {const value=new URL(url,location.origin);return /^\/home\/?$/.test(location.pathname)
        && value.origin===location.origin && /^\/i\/api\/graphql\/[^/]+\/Home(?:Latest)?Timeline$/.test(value.pathname);} catch {return false;}
    }
    function homeTimelineData(payload) {
      const actor=homeFilterAccount();if(!HANDLE.test(actor))return payload;
      try {
        const options=actor===snapshotActor?settings:JSON.parse(stateStore.get(settingsKey(actor)) || 'null');
        if(options?.onlyMarked!==true && options?.onlyRecent!==true && options?.onlyQuota!==true && options?.onlyHistorical!==true)
          return options?.sortByTime===true?sortHomeTimelineByTime(payload):payload;
        let data=snapshot?.actor===actor?snapshot:JSON.parse(localStorage.getItem(key(actor)) || 'null');
        const durable=homeArchives.get(actor);
        if (durable?.actor===actor && data!==durable && !(data && data===hydratedSnapshot)) data=data?.actor===actor?mergeReplyStatsArchive(durable,data):durable;
        // The first timeline response can arrive before the panel restores the outgoing journal.
        if(options.onlyQuota===true && snapshot?.actor!==actor) {
          const outgoing=readOutgoingJournal(actor);
          if(outgoing.length) {
            const saved=data?.actor===actor?data:null;
            data={...saved,actor,outgoingEvents:[...(saved?.outgoingEvents || []),...outgoing]};
          }
        }
        const hours=Number.isFinite(options.hours) && options.hours>0?options.hours:24;
        const timelineHours=Number.isFinite(options.timelineHours) && options.timelineHours>0?options.timelineHours:1;
        const filtered=filterHomeReplyStatsTimeline(payload,actor,
          data && data===snapshot && options===settings ? visibleSnapshot() : filterReplyStats(data?.actor===actor?data:null,options.all?null:hours),
          {onlyMarked:options.onlyMarked===true,onlyHistorical:options.onlyHistorical===true,historyMin:options.historyMin || 1,onlyQuota:options.onlyQuota===true,history:data?.actor===actor?data:null,hours:options.onlyRecent===true?timelineHours:null});
        return options.sortByTime===true?sortHomeTimelineByTime(filtered):filtered;
      } catch {return payload;}
    }
    function homePagingNote(text) {
      if(active)return;uiMessage=text;
      if(panel)panel.querySelector('#rs-message').textContent=text;
    }
    function stopHomeCursor(payload) {
      const timeline=payload?.data?.home?.home_timeline_urt;if(!timeline)return payload;
      const instructions=timeline.instructions.map(item=>item.entries?{...item,entries:item.entries.filter(e=>e.content?.cursorType!=='Bottom')}
        :item.entry?.content?.cursorType==='Bottom'?null:item).filter(Boolean);
      if(!instructions.some(item=>item.type==='TimelineTerminateTimeline' && item.direction==='Bottom'))instructions.push({type:'TimelineTerminateTimeline',direction:'Bottom'});
      return {...payload,data:{...payload.data,home:{...payload.data.home,home_timeline_urt:{...timeline,instructions}}}};
    }
    async function completeHomeTimeline(original,context) {
      const start=performance.now();
      await prepareHomeData();
      let filtered=homeTimelineData(original);
      performance.clearMeasures('x-home-filter');
      performance.measure('x-home-filter',{start,end:performance.now()});
      if(filtered===original || homeTimelinePostCount(filtered)>0)return filtered;
      if(!homeTimelinePostCount(original))return stopHomeCursor(filtered);
      const actor=homeFilterAccount(),seen=new Set();let page=original;
      for(let count=1;count<2;count++) {
        const cursor=homeTimelineBottom(page);
        if(!cursor || seen.has(cursor))return stopHomeCursor(filtered);
        seen.add(cursor);
        if(!/^\/home\/?$/.test(location.pathname) || homeFilterAccount()!==actor || context.signal?.aborted)return filtered;
        let body,url;
        try {
          url=new URL(context.url,location.origin);
          if(/^GET$/i.test(context.method)) {
            const variables=JSON.parse(url.searchParams.get('variables') || '{}');
            url.searchParams.set('variables',JSON.stringify({...variables,cursor}));
          } else if(/^POST$/i.test(context.method)) {
            body=JSON.parse(await context.body);if(!body?.variables)return filtered;
            body=JSON.stringify({...body,variables:{...body.variables,cursor}});
          } else return filtered;
        } catch {return filtered;}
        homePagingNote(`首页正在继续加载：已跳过 ${count} 个没有匹配帖子的分页…`);
        if(context.signal?.aborted || !/^\/home\/?$/.test(location.pathname) || homeFilterAccount()!==actor)return filtered;
        const controller=new AbortController(),abort=()=>controller.abort();
        context.signal?.addEventListener('abort',abort,{once:true});
        const timeout=setTimeout(abort,2000);
        try {
          const response=await originalFetch.call(window,url.href,{method:context.method,headers:context.headers,body,
            credentials:'same-origin',signal:controller.signal});
          if(!response.ok)throw new Error(`HTTP ${response.status}`);
          page=await response.json();if(page.errors?.length)throw new Error('X 返回错误');
          const next=homeTimelineData(page);
          if(next===page)return filtered;
          filtered=mergeHomeTimelinePages(filtered,next);
          if(homeTimelinePostCount(filtered)>0){homePagingNote(`首页已继续加载，跳过 ${count} 个无匹配分页。`);return filtered;}
          if(!homeTimelinePostCount(page))return stopHomeCursor(filtered);
        } catch(error) {
          if(!context.signal?.aborted)homePagingNote(`首页续页已停止：${error.message}。可稍后刷新重试。`);
          return stopHomeCursor(filtered);
        } finally {clearTimeout(timeout);context.signal?.removeEventListener('abort',abort);}
      }
      homePagingNote('连续2页没有匹配帖子，已暂停续页，可刷新首页再试。');return stopHomeCursor(filtered);
    }
    function prepareHomeXhr(xhr) {
      const nativeText=Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype,'responseText')?.get;
      const nativeResponse=Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype,'response')?.get;
      if(!nativeText || !nativeResponse)return;
      const controller=new AbortController(),originalAbort=xhr.abort;
      const version=homeVersions.get(xhr);
      let waiting=false,done=false;
      const events=['readystatechange','load','loadend'];
      const cleanup=()=>{for(const event of events)xhr.removeEventListener(event,gate,true);if(xhr.abort===abort)xhr.abort=originalAbort;homeLoads.delete(xhr);};
      const abort=()=>{
        const pending=waiting;done=true;waiting=false;controller.abort();cleanup();
        const result=originalAbort.call(xhr);
        if(pending){xhr.dispatchEvent(new Event('abort'));xhr.dispatchEvent(new Event('loadend'));}
        return result;
      };
      const gate=event=>{
        if(done)return;
        if(waiting){event.stopImmediatePropagation();return;}
        if(xhr.readyState!==4)return;
        if(xhr.status<200 || xhr.status>=300){done=true;cleanup();return;}
        let raw;
        try {raw=xhr.responseType==='json'?nativeResponse.call(xhr):JSON.parse(nativeText.call(xhr));} catch {done=true;cleanup();return;}
        performance.clearMeasures('x-home-request');
        performance.measure('x-home-request',{start:homeLoads.get(xhr).start,end:performance.now()});
        waiting=true;event.stopImmediatePropagation();
        completeHomeTimeline(raw,{url:urls.get(xhr),method:homeMethods.get(xhr),headers:homeHeaders.get(xhr),body:Promise.resolve(homeLoads.get(xhr)?.body),signal:controller.signal})
          .catch(()=>{homePagingNote('首页筛选数据加载失败，请刷新重试。');return homeTimelineData(raw);}).then(result=>{
            if(done || controller.signal.aborted)return;
            const text=JSON.stringify(result);
            Object.defineProperty(xhr,'responseText',{configurable:true,get:()=>homeVersions.get(xhr)===version?text:nativeText.call(xhr)});
            Object.defineProperty(xhr,'response',{configurable:true,get:()=>homeVersions.get(xhr)===version?(xhr.responseType==='json'?result:text):nativeResponse.call(xhr)});
            done=true;waiting=false;cleanup();
            for(const type of events)xhr.dispatchEvent(new Event(type));
          });
      };
      xhr.abort=abort;homeLoads.set(xhr,{cancel:abort});
      for(const event of events)xhr.addEventListener(event,gate,true);
    }
    function recordOutgoingReply(data,actor,variables) {
      if (!HANDLE.test(actor) || ownHandle()!==actor || data?.errors?.length) return;
      let tweet=data?.data?.create_tweet?.tweet_results?.result;
      if(tweet?.__typename==='TweetWithVisibilityResults')tweet=tweet.tweet;
      const legacy=tweet?.legacy,author=tweet?.core?.user_results?.result;
      const parent=variables?.reply?.in_reply_to_tweet_id;
      const recipient=legacy?.in_reply_to_screen_name;
      const serverRepliedAt=Date.parse(legacy?.created_at),confirmedAt=Date.now();
      // 成功响应已证明回复发生；服务端秒级时间略超前时，不让分钟缓存把它排除为未来记录。
      const repliedAt=Math.min(serverRepliedAt,confirmedAt);
      if ((author?.core?.screen_name || author?.legacy?.screen_name)?.toLowerCase()!==actor
        || !/^\d+$/.test(tweet?.rest_id || '') || !/^\d+$/.test(parent || '')
        || legacy?.in_reply_to_status_id_str!==parent || legacy?.conversation_id_str!==parent || !HANDLE.test(recipient || '')
        || recipient.toLowerCase()===actor || !Number.isFinite(repliedAt)) return;
      if(panel && snapshotActor!==actor)refresh();
      if(snapshot && snapshot.actor!==actor)return;
      snapshot ||= {version:1,actor,windowStart:repliedAt,windowEnd:repliedAt,statisticsAt:new Date(repliedAt).toISOString(),posts:[],events:[],notes:[],status:'finished'};
      const event={replyId:tweet.rest_id,author:recipient,authorId:legacy.in_reply_to_user_id_str || '',postId:parent,rootPostId:legacy.conversation_id_str,repliedAt,
        ...(serverRepliedAt>confirmedAt?{serverRepliedAt}:{})};
      const events=mergeOutgoingReplyStatsEvents([...(snapshot.outgoingEvents || []),event]);
      const previous=snapshot.outgoingEvents || [];
      if(events.length===previous.length && events.every((item,index)=>item.replyId===previous[index].replyId && item.rootPostId===previous[index].rootPostId))return;
      snapshot={...snapshot,outgoingEvents:events,windowStart:Math.min(snapshot.windowStart,repliedAt),windowEnd:Math.max(snapshot.windowEnd,repliedAt),statisticsAt:new Date().toISOString()};
      snapshotActor=actor;uiMessage=`已记录回复 @${recipient} 的主帖（同一主帖计一次）。`;
      replySync?.postMessage({actor,event});
      saveOutgoingQuickly();countBadges?.afterReply();paint();
    }
    const isOwnProfile = () => !!ownHandle() && profileHandle(location.href).toLowerCase() === ownHandle();
    function ownPostId() {
      const match=location.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)\/?$/);
      return match && match[1].toLowerCase()===ownHandle() ? match[2] : '';
    }
    const canCollect = () => isOwnProfile() || !!ownPostId();
    const outgoingIntentKey = 'local.x.reply-stats.collect-outgoing';
    const onOwnReplies = () => {
      const actor = ownHandle();
      return !!actor && location.pathname.replace(/\/$/,'').toLowerCase() === `/${actor}/with_replies`;
    };
    function guard() {
      if (!active || controller.signal.aborted) throw new Error('已停止采集');
      if (ownHandle() !== taskActor || location.pathname !== taskPath) throw new Error('页面或登录账号已变化，采集已停止');
    }
    async function query(kind, variables) {
      guard();
      if (++requests > 500) throw new Error('已达到本轮分页上限，未采集部分已标明');
      // 两条帖子队列共用请求节奏；每条帖子的分页仍按顺序读取。
      const now = Date.now(), wait = Math.max(0,nextRequestAt-now);
      nextRequestAt = Math.max(now,nextRequestAt) + 300;
      if (wait) await new Promise(resolve=>setTimeout(resolve,wait));
      guard();
      const csrf = document.cookie.split(';').map(s=>s.trim()).find(s=>s.startsWith('ct0='))?.slice(4);
      if (!bearer || !csrf) throw new Error('尚未取得本页登录请求，请刷新本人主页后再采集');
      const template = templates[kind];
      const url = new URL(template.path,location.origin);
      url.searchParams.set('variables',JSON.stringify({...template.variables,...variables,includePromotedContent:false}));
      url.searchParams.set('features',JSON.stringify(template.features));
      url.searchParams.set('fieldToggles',JSON.stringify(template.fieldToggles));
      const timeout = setTimeout(()=>controller.abort(),20000);
      try {
        const response = await window.fetch(url.href,{method:'GET',credentials:'same-origin',signal:controller.signal,
          headers:{authorization:bearer,'x-csrf-token':decodeURIComponent(csrf),'x-twitter-auth-type':'OAuth2Session','x-twitter-active-user':'yes'}});
        guard();
        if (!response.ok) throw new Error(response.status === 429 ? 'X 请求受限，已停止且不自动重试' : `X 读取失败（${response.status}），未自动重试`);
        const data = await response.json();guard();
        if (data.errors?.length) throw new Error('X 返回错误或部分数据，已停止并保留已采集结果');
        observePublicActivity(data,url.href,taskActor);
        return data;
      } finally {clearTimeout(timeout);}
    }
    function readOutgoingJournal(actor) {
      try {
        const value=JSON.parse(stateStore.get(outgoingKey(actor)) || 'null');
        return value?.version===1 && value.actor===actor && Array.isArray(value.events)?value.events:[];
      } catch {return [];}
    }
    function flushOutgoingSaves() {
      clearTimeout(outgoingSaveTimer);outgoingSaveTimer=null;
      const values=[...pendingOutgoingSaves.values()];pendingOutgoingSaves.clear();
      for(const value of values)save(snapshot?.actor===value.actor?snapshot:value);
    }
    function saveOutgoingQuickly() {
      // 先同步保存较小的回复日志，刷新也能恢复；整份历史稍后合并，给 X 留出完成发送的时间。
      try {
        snapshot={...snapshot,outgoingEvents:mergeOutgoingReplyStatsEvents([...readOutgoingJournal(snapshot.actor),...(snapshot.outgoingEvents || [])])};
        stateStore.set(outgoingKey(snapshot.actor),JSON.stringify({version:1,actor:snapshot.actor,events:snapshot.outgoingEvents}));
      } catch {save();return;}
      pendingOutgoingSaves.set(snapshot.actor,snapshot);
      if(!outgoingSaveTimer)outgoingSaveTimer=setTimeout(flushOutgoingSaves,80);
      countBadges?.refresh();
    }
    function save(value = snapshot) {
      if (!value) return;
      let current=value;
      try {
        const stored=JSON.parse(localStorage.getItem(key(current.actor)) || 'null');
        if (stored?.version===1 && Array.isArray(stored.events) && Array.isArray(stored.posts)) current=mergeReplyStatsArchive(stored,current);
        current={...current,outgoingEvents:mergeOutgoingReplyStatsEvents([...readOutgoingJournal(current.actor),...(current.outgoingEvents || [])])};
        if (!archive) localStorage.setItem(key(current.actor),JSON.stringify(current));
      } catch {if(!archive)uiMessage += '\n本地保存失败，请先导出已有结果。';}
      if(snapshot?.actor===current.actor)snapshot=current;
      if (archive) {
        const legacy=localStorage.getItem(key(current.actor));
        const value={...current,posts:[...current.posts],events:[...current.events],outgoingEvents:[...(current.outgoingEvents || [])],notes:[...current.notes]};
        archivePending=archivePending.then(()=>archive.save(value)).then(saved=>{
          if (legacy && localStorage.getItem(key(value.actor))===legacy) {
            let old;
            try {old=JSON.parse(legacy);} catch {}
            if (old?.version===1 && old.actor===value.actor && Array.isArray(old.events) && Array.isArray(old.posts)) {
              localStorage.removeItem(key(value.actor));
            }
          }
          if (snapshot?.actor===saved.actor) {snapshot=mergeReplyStatsArchive(saved,snapshot);if(panel)paint();}
        }).catch(()=>{uiMessage='历史数据库写入失败，请导出备份。';if(panel)panel.querySelector('#rs-message').textContent=uiMessage;});
      }
      countBadges?.refresh();
    }
    function addNote(text) {if (!snapshot.notes.includes(text)) snapshot.notes.push(text);}
    async function collect() {
      if (active) {paint();return;}
      const currentPostId=ownPostId();
      if (!canCollect()) {uiMessage='请先打开本人主页或本人的具体帖子。';paint();return;}
      if (running) stop('已暂停未回关扫描，开始采集回复统计。');
      const actor = ownHandle(), end = Date.now(), from = settings.all?0:Math.max(0,end-settings.hours*3600000);
      active = true;taskActor = actor;taskPath = location.pathname;requests = 0;nextRequestAt = 0;controller = new AbortController();
      setAssistantView('replies');
      uiMessage = currentPostId ? '正在核验当前帖子，准备增量采集…' : '正在确认本人账号和置顶帖…';paint();
      let began = false;
      const priorSnapshot=snapshot;
      try {
        const identity = (await query('user',{screen_name:actor,withGrokTranslatedBio:true})).data?.user?.result;
        const identityHandle = identity?.core?.screen_name || identity?.legacy?.screen_name;
        if (identityHandle?.toLowerCase() !== actor || !/^\d+$/.test(identity?.rest_id || '')) throw new Error('返回的本人账号不匹配，已取消采集');
        const initialBatches=new Map();
        let targetPost;
        if (currentPostId) {
          const first=readReplyStatsTimeline(await query('detail',{focalTweetId:currentPostId,rankingMode:'Relevance'}),'detail');
          targetPost=first.tweets.find(post=>post.id===currentPostId && post.author.toLowerCase()===actor && !post.parentId);
          if (!targetPost) throw new Error('未能核实当前帖子为本人的主帖，未修改已有统计');
          initialBatches.set(currentPostId,first);
        }
        snapshot = priorSnapshot?.actor===actor
          ? {...priorSnapshot,posts:[...priorSnapshot.posts],events:[...priorSnapshot.events],notes:[...priorSnapshot.notes],
            windowStart:Math.min(priorSnapshot.windowStart,from),windowEnd:Math.max(priorSnapshot.windowEnd,end),statisticsAt:new Date(end).toISOString(),notes:[],status:'running'}
          : {version:1,actor,windowStart:from,windowEnd:end,statisticsAt:new Date(end).toISOString(),posts:[],events:[],notes:[],status:'running'};
        if (currentPostId) {
          const old=snapshot.posts.find(post=>post.id===currentPostId);
          targetPost={...targetPost,pinned:targetPost.pinned || !!old?.pinned};
          snapshot.posts=snapshot.posts.filter(post=>post.id!==currentPostId);snapshot.posts.push(targetPost);
          snapshot.incremental=true;snapshot.lastIncrement={postId:currentPostId,windowStart:from,windowEnd:end};
        }
        snapshotActor = actor;began = true;save();
        const posts = new Map(), seenCursors = new Set();
        let cursor, profileFinished = false;
        for (let page=0;!currentPostId && page<100;page++) {
          uiMessage = `正在读取本人帖子，第 ${page+1} 页…`;paint();
          const batch = readReplyStatsTimeline(await query('profile',{userId:identity.rest_id,count:40,...(cursor?{cursor}:{})}),'profile');
          if (batch.unavailable) addNote('本人帖子列表含不可用条目，可能漏采。');
          for (const post of selectReplyStatsPosts(batch.tweets,actor,from,end)) {
            posts.set(post.id,{...post,pinned:post.pinned || !!posts.get(post.id)?.pinned});
          }
          snapshot.posts = [...new Map([...snapshot.posts,...posts.values()].map(post=>[post.id,post])).values()];save();
          const pastWindow = batch.tweets.some(post=>!post.pinned && post.author.toLowerCase()===actor && post.createdAt<=from);
          const next = batch.cursors.find(item=>item.type==='Bottom')?.value;
          if (pastWindow || !next || !batch.tweets.length) {profileFinished=true;break;}
          if (seenCursors.has(next)) {addNote('本人帖子分页重复，帖子范围可能不完整。');break;}
          seenCursors.add(next);cursor=next;
        }
        if (!currentPostId && !profileFinished) addNote('本人帖子分页未能确认结束，范围可能不完整。');
        // 先完成近期帖子，长置顶帖不再阻塞全部名单；不同帖子最多并行两条。
        const jobs = (currentPostId ? [targetPost] : [...posts.values()]).sort((a,b)=>Number(a.pinned)-Number(b.pinned) || b.createdAt-a.createdAt);
        let done = 0, nextJob = 0, failure;
        async function collectPost(post) {
          const queue = [null], seen = new Set();let pages = 0;
          while (queue.length) {
            guard();
            const next = queue.shift();pages++;
            uiMessage = `已完成 ${done}/${jobs.length} 篇 · ${currentPostId?'本帖增量采集':'正在读取'+(post.pinned?'置顶帖':'帖子')}回复第 ${pages} 页`;paint();
            const batch = initialBatches.get(post.id) || readReplyStatsTimeline(await query('detail',{focalTweetId:post.id,rankingMode:'Relevance',...(next?{cursor:next}:{})}),'detail');
            initialBatches.delete(post.id);
            // 首屏必须核验主帖身份；不把其他会话或推荐帖当成本帖回复。
            if (!next && !batch.tweets.some(tweet=>tweet.id===post.id && tweet.author.toLowerCase()===actor && !tweet.parentId)) {
              addNote(`帖子 ${post.id} 未返回匹配的本人主帖，已跳过。`);break;
            }
            // 已读取到的直接回复全部入库，显示时间筛选不删除历史记录。
            addReplyStatsEvents(snapshot,post.id,batch.tweets.filter(tweet=>tweet.isBlueVerified),0,end);
            if (batch.unavailable) addNote(`帖子 ${post.id} 含不可见回复，名单可能不完整。`);
            // X 到底后仍可能返回不断变化的 Bottom 游标；空页不能继续追这个游标。
            const exhausted = !batch.unavailable && !batch.tweets.some(tweet=>tweet.id!==post.id);
            for (const item of batch.cursors) if ((!exhausted || item.type!=='Bottom') && !seen.has(item.value)) {
              seen.add(item.value);queue.push(item.value);
            }
            save();paint();
          }
          done++;
        }
        async function worker() {
          while (!failure && nextJob<jobs.length) {
            const post=jobs[nextJob++];
            try {await collectPost(post);}
            catch (error) {if(!failure)failure=error;controller.abort();return;}
          }
        }
        await Promise.all(Array.from({length:Math.min(2,jobs.length)},()=>worker()));
        if (failure) throw failure;
        snapshot.status = currentPostId && priorSnapshot?.actor===actor && priorSnapshot.status==='partial' ? 'partial' : 'finished';
        uiMessage = currentPostId ? `本帖增量采集结束 · 已合并到 ${snapshot.posts.length} 篇帖子的统计，其他记录保留。`
          : `采集结束 · 本轮 ${jobs.length} 篇，历史已保存 ${snapshot.posts.length} 篇，重复回复已去重。`;
      } catch (error) {
        const reason = error.name==='AbortError' ? '已停止或请求超时，未自动重试' : error.message;
        if (began) {snapshot.status='partial';addNote(reason);}
        uiMessage = reason + (began?'；可导出已采集名单。':'；保留上次统计。');
      } finally {
        if (began) {snapshot.statisticsAt=new Date().toISOString();save();await archivePending;}
        active=false;controller=null;paint();
      }
    }
    let navigationId = 0;
    async function navigateProfile(actor, destination='profile') {
      const id=++navigationId, following=destination==='following';
      const profile='/'+actor;
      const target=profile+(following?'/following':destination==='replies'?'/with_replies':'');
      const clean=path=>path.toLowerCase().replace(/\/$/,'');
      const current=()=>clean(location.pathname);
      const start=current();
      const find=path=>{
        const selector=following && path===target
          ? 'a[href*="/following" i]'
          : 'a[data-testid="AppTabBar_Profile_Link"], a[role="tab"][href], [role="tablist"] a[href]';
        return Array.from(document.querySelectorAll(selector)).find(a=>
          a.origin===location.origin && clean(a.pathname)===path && (!a.target || a.target==='_self') && !a.hasAttribute('download'));
      };
      if(destination!=='replies'){try{sessionStorage.removeItem(outgoingIntentKey);}catch{}}
      if (start === target) return;
      const direct = find(target);
      if (direct) { direct.click(); return; }
      const home = find(profile);
      if (target!==profile && (start===profile || home)) {
        let arrived = start === profile;
        if (!arrived) home.click();
        const deadline = Date.now() + 8000;
        while (true) {
          await new Promise(resolve => setTimeout(resolve, 100));
          if(id!==navigationId || current()===target || (following && assistantView!=='following'))return;
          arrived ||= current() === profile;
          if (current() !== (arrived ? profile : start) || ownHandle() !== actor) {
            try { sessionStorage.removeItem(outgoingIntentKey); } catch {}
            return;
          }
          const tab = arrived && find(target);
          if (tab) { tab.click(); return; }
          if (Date.now() >= deadline) break;
        }
      }
      location.assign(target);
    }
    async function collectOutgoing() {
      if (active) return;
      const actor = ownHandle();
      if (!actor) return;
      if (!onOwnReplies()) {
        try {sessionStorage.setItem(outgoingIntentKey,JSON.stringify({actor,expires:Date.now()+60000}));} catch {}
        await navigateProfile(actor,'replies');
        return;
      }
      if (!templates.replies) {
        uiMessage='等待 X 加载「回复」页后再试；如果仍无法读取，请刷新该页。';paint();return;
      }
      if (snapshotActor!==actor) refresh();
      if (running) stop('已暂停未回关扫描，开始补采我回他。');
      const end=Date.now(), from=settings.all?0:Math.max(0,end-settings.hours*3600000);
      try {sessionStorage.removeItem(outgoingIntentKey);} catch {}
      active=true;taskActor=actor;taskPath=location.pathname;requests=0;nextRequestAt=0;controller=new AbortController();
      const previouslyCounted=new Set((snapshot?.outgoingEvents || []).filter(isOutgoingRootReply).map(event=>event.rootPostId));
      const added=new Set(), cursors=new Set();
      let cursor, incomplete=false;
      try {
        const identity=(await query('user',{screen_name:actor})).data?.user?.result;
        const handle=identity?.core?.screen_name || identity?.legacy?.screen_name;
        if (handle?.toLowerCase()!==actor || !/^\d+$/.test(identity?.rest_id || '')) throw new Error('返回的本人账号不匹配');
        for (let page=1;;page++) {
          uiMessage=`正在补采我回他，第 ${page} 页 · 已新增 ${added.size} 条…`;paint();
          const batch=readReplyStatsTimeline(await query('replies',{userId:identity.rest_id,...(cursor?{cursor}:{})}),'profile');
          incomplete ||= batch.unavailable>0;
          const own=batch.tweets.filter(tweet=>tweet.authorId===identity.rest_id && !tweet.pinned && !tweet.retweet);
          const events=own.filter(tweet=>tweet.createdAt>from && tweet.createdAt<=end && /^\d+$/.test(tweet.parentId)
            && tweet.parentId===tweet.rootId && HANDLE.test(tweet.recipient) && tweet.recipient.toLowerCase()!==actor)
            .map(tweet=>({replyId:tweet.id,author:tweet.recipient,authorId:tweet.recipientId,postId:tweet.parentId,rootPostId:tweet.rootId,repliedAt:tweet.createdAt}));
          if (events.length) {
            snapshot ||= {version:1,actor,windowStart:from,windowEnd:end,statisticsAt:new Date(end).toISOString(),posts:[],events:[],notes:[],status:'finished'};
            snapshot={...snapshot,outgoingEvents:mergeOutgoingReplyStatsEvents([...(snapshot.outgoingEvents || []),...events]),
              windowStart:Math.min(snapshot.windowStart,from),windowEnd:Math.max(snapshot.windowEnd,end)};
            for (const event of events) if (!previouslyCounted.has(event.rootPostId)) added.add(event.rootPostId);
            saveOutgoingQuickly();
          }
          const next=batch.cursors.find(item=>item.type==='Bottom')?.value;
          if (!next || (own.length && own.every(tweet=>tweet.createdAt<=from))) break;
          if (cursors.has(next)) throw new Error('X 返回了重复分页');
          cursors.add(next);cursor=next;
        }
        uiMessage=`补采完成 · 新增 ${added.size} 条${incomplete?'；部分条目不可读':''}。`;
      } catch (error) {
        const reason=error.name==='AbortError'?'已停止或请求超时':error.message;
        uiMessage=`补采未完成 · ${reason}；已采集 ${added.size} 条。`;
      } finally {
        flushOutgoingSaves();await archivePending;
        active=false;controller=null;paint();
      }
    }
    function exportCSV(details = false) {
      if (!snapshot || snapshot.actor!==ownHandle()) return;
      const shown=visibleSnapshot();
      const url=URL.createObjectURL(new Blob([details?replyStatsDetailsCSV(shown):replyStatsCSV(shown)],{type:'text/csv;charset=utf-8;'}));
      const link=document.createElement('a');link.href=url;
      link.download=`x-reply-${details?'details':'stats'}-${snapshot.actor}-${snapshot.statisticsAt.slice(0,10)}${snapshot.status!=='finished' || snapshot.notes.length?'-partial':''}.csv`;
      document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
    }
    function updateMessage() {
      const message=panel.querySelector('#rs-message'), timelineMessage=panel.querySelector('#timeline-message');
      message.textContent=/^已恢复上次回复统计。$|^首页时间线设置已保存/.test(uiMessage)?'':uiMessage;
      message.title=uiMessage;
      if(timelineMessage)timelineMessage.textContent=/首页时间线设置|设置未保存/.test(uiMessage)?uiMessage:'';
    }
    function pageRows(body,rows,key) {
      const box=body.closest('.rs-table'),size=100,pages=Math.max(1,Math.ceil(rows.length/size));
      let nav=body.pager;
      if(!nav){
        nav=body.pager=document.createElement('div');
        nav.className='rs-pager';
        nav.innerHTML='<button type="button" title="上一页" aria-label="上一页">‹</button><input aria-label="页码" type="number" min="1"><span></span><button type="button" title="下一页" aria-label="下一页">›</button>';
        if(body.id==='rs-summary')panel.querySelector('.rs-footer').append(nav);
        else box.before(nav);
        const go=n=>{
          nav.page=n;box.scrollTop=0;
          if(body.id==='rs-details')detailsWereOpen=false;
          paint();
        };
        nav.firstElementChild.onclick=()=>go(nav.page-1);
        nav.lastElementChild.onclick=()=>go(nav.page+1);
        nav.children[1].onchange=e=>go(Math.trunc(Number(e.target.value))||1);
      }
      if(nav.rangeKey!==key){nav.rangeKey=key;nav.page=1;box.scrollTop=0;}
      const page=nav.page=Math.max(1,Math.min(nav.page,pages));
      nav.hidden=pages===1;
      nav.firstElementChild.disabled=page===1;
      nav.lastElementChild.disabled=page===pages;
      nav.children[1].max=pages;
      nav.children[1].value=page;
      nav.children[2].textContent='/ '+pages+' 页';
      return rows.slice((page-1)*size,page*size);
    }
    function paint() {
      if (!panel) return;
      countBadges?.refresh();
      ownPostFilter?.refresh();
      panel.__xFirstSeenPanel?.updateInteractions(snapshot);
      updateMessage();
      panel.querySelector('#rs-start').disabled=active || !canCollect();
      panel.querySelector('#rs-start').textContent=ownPostId()?'增量采集本帖':'增量采集';
      panel.querySelector('#rs-outgoing').disabled=active || !ownHandle();
      panel.querySelector('#rs-stop').disabled=!active;
      panel.querySelector('#rs-export').disabled=!snapshot || snapshot.actor!==ownHandle();
      panel.querySelector('#rs-export-details').disabled=!snapshot || snapshot.actor!==ownHandle();
      if(panel.querySelector('.body').hidden || assistantView!=='replies') {
        const body=panel.querySelector('#rs-summary'),details=panel.querySelector('#rs-details');
        if(body.childElementCount)body.replaceChildren();
        if(details.childElementCount)details.replaceChildren();
        detailEvents=[];detailsWereOpen=false;
        return;
      }
      if(document.hidden || panel.querySelector('.body').hidden || assistantView!=='replies')return;
      const shown=visibleSnapshot(), allRows=summarizeReplyStats(shown,true);
      const query=(panel.querySelector('#rs-find-input')?.value||'').trim().toLowerCase().replace(/^@/,'');
      const filtered=onlyUnreplied?allRows.filter(row=>row.outgoingCount===0):onlyNotRepliedMe?allRows.filter(row=>row.count===0):allRows;
      const rows=query?filtered.filter(r=>(r.handle+' '+(r.name||records.get(r.handle.toLowerCase())?.name||'')).toLowerCase().includes(query)):filtered,total=rows.reduce((n,row)=>n+row.count,0);
      if (activitySort!=='none') {
        rows.sort((a,b)=>{
          const left=a[sortKey], right=b[sortKey];
          if (sortKey==='lastActiveAt' && (!left || !right)) return Number(!!right)-Number(!!left);
          return activitySort==='descending' ? right-left : left-right;
        });
      }
      const outgoingTotal=rows.reduce((n,row)=>n+row.outgoingCount,0);
      const totals=panel.querySelector('#rs-count');
      [rows.length,total,outgoingTotal].forEach((n,i)=>{totals.children[i].querySelector('b').textContent=n.toLocaleString();});
      panel.querySelector('[data-assistant-view=replies]').dataset.n=String(rows.length);
      const maxCount=rows.reduce((v,r)=>Math.max(v,r.count,r.outgoingCount),1);
      const empty=panel.querySelector('#rs-empty');
      empty.hidden=!!rows.length;
      if(!rows.length)empty.replaceChildren(query||filtered.length!==allRows.length
        ?emptyPanel('search','没有匹配的账号','换个搜索词或调整名单筛选')
        :emptyPanel('replies','当前范围没有回复记录','调整统计范围，或前往本人主页采集'));
      panel.querySelector('#rs-count').title=`当前列表：他回复我 ${total} 次，我回复他 ${outgoingTotal} 次；同一人同一主帖计一次`;
      panel.querySelector('#rs-window').textContent=shown ? (settings.all?'显示全部已保存历史':`显示最近 ${settings.hours} 小时：${formatFirstSeen(new Date(shown.windowStart).toISOString())} 至 ${formatFirstSeen(new Date(shown.windowEnd).toISOString())}`)
        + `\n历史永久保留 ${snapshot.events.length} 条，当前范围 ${shown.events.length} 条。` : '';
      panel.querySelector('#rs-notes').textContent=['名单合并“他回复我”和“我回复他”的账号，没有的次数显示0；“我回复他”只统计发送成功且直接回复他的主帖，同一主帖一次。旧记录中无法核实主帖的保留但暂不计数。',...(snapshot?.notes || [])].join('\n');
      if (onlyNotRepliedMe) void loadMutedAccounts(snapshot?.actor);
      const body=panel.querySelector('#rs-summary'),handles=new Set();
      const whiteProfiles=new Map((actions?.whiteItems() || []).map(item=>[item.handle.toLowerCase(),item]));
      let position=body.firstElementChild;
      const rangeKey=[shown?.actor,settings.all,settings.hours].join('/');
      for (const row of pageRows(body,rows,[rangeKey,onlyUnreplied,onlyNotRepliedMe,query,sortKey,activitySort].join('/'))) {
        const handle=row.handle.toLowerCase();handles.add(handle);
        let tr=summaryRows.get(handle);
        if(!tr) {
          tr=document.createElement('tr');const name=document.createElement('td'),link=document.createElement('a');
          link.target='_blank';link.rel='noopener noreferrer';
          const mute=document.createElement('button');mute.type='button';mute.className='rs-mute';mute.hidden=true;
          name.append(link,mute);
          tr.append(name,document.createElement('td'),document.createElement('td'),document.createElement('td'));summaryRows.set(handle,tr);
        }
        const link=tr.cells[0].firstChild;
        const mute=tr.cells[0].querySelector('.rs-mute');
        const actor=snapshot.actor, muteStatus=requestedMutes.get(actor+'/'+handle);
        mute.hidden=!onlyNotRepliedMe;
        if (onlyNotRepliedMe) {
          const official=mutedActor===actor && (mutedHandles.has(handle) || mutedIds.has(row.authorId));
          mute.disabled=muteStatus!==undefined || official || mutedActor===actor && muteSyncStatus==='loading';
          mute.textContent=muteStatus===true || official?'已静音':muteStatus===false?'静音中':muteSyncStatus==='loading'?'查询中':'静音';
          mute.title='调用 X 官方静音，减少该账号在首页时间线中的内容';
          mute.setAttribute('aria-label','静音 @'+row.handle);
          mute.onclick=()=>{void muteAccount(mute,row,actor);};
        }
        const cached=owner===snapshot.actor?records.get(handle):null;
        const nickname=row.name || (cached?.name!==cached?.handle?cached?.name:'') || '';
        const label=nickname?`${nickname} @${row.handle}`:`@${row.handle}`;
        const profile=snapshot.userProfiles?.[row.authorId || 'handle:'+handle];
        const followed=cached || whiteProfiles.get(handle),live=recentVerifications.get(handle);
        const known=hasVerification(profile) && (profile.verificationCheckedAt||0)>=(followed?.verificationCheckedAt||0)
          ? profile : followed;
        const badge=badgeKind(withProfileVerification(actor,{...verificationFields((live?.verificationCheckedAt||0)>(known?.verificationCheckedAt||0) ? live : known),handle}));
        if(link.title!==label || link.dataset.badge!==badge || (!link.querySelector('img') && faceUrls.has(handle) && !link.dataset.tried)){
          link.href='https://x.com/'+row.handle;link.title=label;link.dataset.badge=badge;link.replaceChildren();
          const identity=document.createElement('span');identity.className='xa-identity';
          const nameLine=document.createElement('span');nameLine.className='xa-reply-name';
          const caption=document.createElement('span');caption.className=nickname?'xa-name':'xa-id';caption.textContent=nickname || '@'+row.handle;
          nameLine.append(caption);
          if(badge)nameLine.append(createVerifiedBadge(badge));
          identity.append(nameLine);
          if(nickname){
            const id=document.createElement('span');id.className='xa-id';id.textContent=' @'+row.handle;identity.append(id);
          }
          link.append(identity);
          addFace(link,handle,nickname);if(faceUrls.has(handle))link.dataset.tried='1';
        }
        [row.count,row.outgoingCount].forEach((number,i)=>{
          const cell=tr.cells[i+1];
          if(cell.textContent!==String(number))cell.textContent=String(number);
          cell.classList.toggle('zero',!number);
          cell.style.setProperty('--share',(100*number/maxCount)+'%');
        });
        const lastActive=row.lastActiveAt?formatFirstSeen(new Date(row.lastActiveAt).toISOString()):'';
        const activityDate=lastActive.slice(0,4)===String(new Date().getFullYear())?lastActive.slice(5,10):lastActive.slice(0,10);
        if(tr.cells[3].textContent!==activityDate)tr.cells[3].textContent=activityDate;
        tr.cells[3].title=lastActive?`已读取到的最近公开发帖或回复：${lastActive}；可能不是实际最近一次活动`:'';
        if(position!==tr)body.insertBefore(tr,position);
        else position=position.nextElementSibling;
      }
      for(const [handle,tr] of summaryRows)if(!handles.has(handle)){tr.remove();summaryRows.delete(handle);}
      const detailTitle=panel.querySelector('#rs-detail-count');
      detailTitle.textContent='明细 · '+(shown?.events.length || 0).toLocaleString();
      detailTitle.title='采集明细已去重，右键可导出汇总或明细';
      const detailsBody=panel.querySelector('#rs-details'),open=panel.querySelector('#rs-detail-section').open;
      const currentEvents=shown?.events || [];
      if(!open && !detailsWereOpen)return;
      if(open && detailsWereOpen && detailsBody.pager?.rangeKey===rangeKey && currentEvents===detailEvents)return;
      if(detailsBody.pager?.rangeKey===rangeKey && open===detailsWereOpen && currentEvents.length===detailEvents.length && currentEvents.every((event,index)=>{
        const previous=detailEvents[index];return event.replyId===previous.replyId && event.author===previous.author && event.postId===previous.postId && event.repliedAt===previous.repliedAt;
      }))return;
      detailEvents=currentEvents;detailsWereOpen=open;detailsBody.replaceChildren();
      if (open) for (const event of pageRows(detailsBody,replyStatsDetails(shown),rangeKey)) {
        const tr=document.createElement('tr');
        for (const value of [event.replyId,`@${event.author}`,event.postId,formatFirstSeen(new Date(event.repliedAt).toISOString()),'1']) {
          const td=document.createElement('td');td.textContent=value;tr.append(td);
        }
        detailsBody.append(tr);
      }
    }
    function refresh() {
      const me=ownHandle();
      if(HANDLE.test(me))rememberHomeAccount(me);
      if (active && (me!==taskActor || location.pathname!==taskPath)) controller?.abort();
      if (!active && me!==snapshotActor) {
        snapshotActor=me;snapshot=null;
        restoreUiFilter(me);
        settings={hours:24,all:false,onlyMarked:false,onlyRecent:false,timelineHours:1};
        try {const saved=JSON.parse(stateStore.get(settingsKey(me)) || 'null');
          if (Number.isFinite(saved?.hours) && saved.hours>0) settings={hours:saved.hours,all:saved.all===true,onlyMarked:saved.onlyMarked===true,
            sortByTime:saved.sortByTime===true,onlyHistorical:saved.onlyHistorical===true,historyMin:saved.historyMin || 1,onlyQuota:saved.onlyQuota===true,onlyRecent:saved.onlyRecent===true,timelineHours:Number.isFinite(saved.timelineHours) && saved.timelineHours>0?saved.timelineHours:1};
        } catch { /* 无效筛选回到默认24小时。 */ }
        panel.querySelector('#rs-hours').value=String(settings.hours);
        panel.querySelector('#rs-all-history').checked=settings.all;
        panel.querySelector('#rs-hours').disabled=settings.all;
        panel.querySelector('#rs-only-marked').checked=settings.onlyMarked;
        panel.querySelector('#rs-only-history').checked=settings.onlyHistorical===true;
        panel.querySelector('#rs-history-min').value=settings.historyMin || 1;
        panel.querySelector('#rs-history-min').disabled=!settings.onlyHistorical;
        panel.querySelector('#rs-only-quota').checked=settings.onlyQuota===true;
        panel.querySelector('#rs-sort-time').checked=settings.sortByTime===true;
        panel.querySelector('#rs-only-recent').checked=settings.onlyRecent;
        panel.querySelector('#rs-timeline-hours').value=String(settings.timelineHours);
        panel.querySelector('#rs-timeline-hours').disabled=!settings.onlyRecent;
        try {const saved=JSON.parse(localStorage.getItem(key(me)) || 'null');
          if (saved?.version===1 && saved.actor===me && Array.isArray(saved.events) && Array.isArray(saved.posts)) {
            snapshot=saved;
            snapshot.events=firstReplyStatsEvents(saved.events);save();
            uiMessage=saved.status==='finished'?'已恢复上次回复统计。':'已恢复上次部分统计，可导出或重新采集。';
          }
        } catch {uiMessage='上次统计读取失败，可重新采集。';}
        try {
          const outgoing=readOutgoingJournal(me);
          if(outgoing.length) {
            snapshot ||= {version:1,actor:me,windowStart:0,windowEnd:Date.now(),statisticsAt:new Date().toISOString(),posts:[],events:[],notes:[],status:'finished'};
            snapshot={...snapshot,outgoingEvents:mergeOutgoingReplyStatsEvents([...(snapshot.outgoingEvents || []),...outgoing])};
            save();
          }
        } catch { /* 主历史库仍可恢复已提交数据。 */ }
        if (archive && HANDLE.test(me)) (initialRead?.actor===me ? initialRead.read : loadArchive(me)).then(saved=>{
          initialRead=null;
          if (!saved || ownHandle()!==me || snapshotActor!==me) return;
          snapshot=snapshot?mergeReplyStatsArchive(saved,snapshot):saved;
          hydratedSnapshot=snapshot;
          homeArchives.set(me,saved);
          paint();
        }).catch(()=>{uiMessage='历史数据库读取失败，请保留本地数据并稍后再试。';paint();});
        paint();
      }
      if (!active && bearer && templates.replies && onOwnReplies()) {
        let intent;
        try {intent=JSON.parse(sessionStorage.getItem(outgoingIntentKey) || 'null');} catch {}
        if (intent) {
          sessionStorage.removeItem(outgoingIntentKey);
          if (intent.actor===me && intent.expires>Date.now()) void collectOutgoing();
        }
      }
      const onOwnProfile=canCollect();
      // 去关注页可能途经本人主页，保留用户选择的关注管理视图。
      if (onOwnProfile && !wasOwnProfile && !panel.querySelector('#xa-follow-link')?.hasAttribute('aria-busy')) setAssistantView('replies');
      wasOwnProfile=onOwnProfile;
      if (panel) {
        const hint=panel.querySelector('#rs-profile-hint');
        hint.hidden=active || onOwnProfile || !HANDLE.test(me);
        if(!hint.hidden && hint.getAttribute('href')!=='/'+me)hint.href='/'+me;
        panel.querySelector('#rs-start').disabled=active || !onOwnProfile;
        panel.querySelector('#rs-start').textContent=ownPostId()?'增量采集本帖':'增量采集';
        panel.querySelector('#rs-export').disabled=!snapshot || snapshot.actor!==me;
        panel.querySelector('#rs-export-details').disabled=!snapshot || snapshot.actor!==me;
      }
      const minute=Math.floor(Date.now()/60000);
      if (minute!==lastViewMinute) {lastViewMinute=minute;paint();}
    }
    function mount(panelRoot) {
      if (panel) return;
      panel=panelRoot;
      const view=document.createElement('div');view.id='page-replies';view.className='xa-page';view.dataset.page='replies';
      view.hidden=true;view.setAttribute('role','tabpanel');view.setAttribute('aria-labelledby','xa-tab-replies');
      view.innerHTML=`
        <div id="reply-stats-view">
          <div class="filters list-filters">
          <div class="rs-range">${panelIcon('clock',15)}
            <label>近 <input id="rs-hours" type="number" min="0" step="any" value="24" aria-label="显示最近多少小时"> 小时</label>
            <label title="显示全部已保存历史"><input id="rs-all-history" type="checkbox" aria-label="全部历史"><span>全部<span class="long-label">历史</span></span></label>
          </div>
            <label class="search">${panelIcon('search',16)}<input id="rs-find-input" type="search" placeholder="搜索账号" aria-label="搜索互动昵称或账号"></label>
            <label class="select">${panelIcon('filter',15)}
              <select id="rs-list-filter" aria-label="名单筛选"><option value="all">全部名单</option><option value="outgoing">我未回复</option><option value="incoming">未回复我</option></select>
              ${panelIcon('down',14)}
            </label>
          </div>
          <p id="rs-message" role="status"></p>
          <div id="rs-count" class="metrics">
            <div>${panelIcon('following',18)}<b>0</b>互动人数</div>
            <div>${panelIcon('replies',18)}<b>0</b>他回我</div>
            <div>${panelIcon('arrow',18)}<b>0</b>我回他</div>
          </div>
          <div class="rs-table">
            <table><thead><tr><th>昵称 / ID</th><th>他回</th></tr></thead><tbody id="rs-summary"></tbody></table>
            <div id="rs-empty" hidden></div>
          </div>
          <div class="rs-footer foot">
            <details id="rs-detail-section">
              <summary id="rs-detail-count">采集明细</summary>
              <div class="rs-table"><table>
                <thead><tr><th>回复唯一ID</th><th>账号</th><th>帖子ID</th><th>回复时间</th><th>计入次数</th></tr></thead>
                <tbody id="rs-details"></tbody>
              </table></div>
            </details>
            <details id="rs-info"><summary>${panelIcon('info',15)}统计说明</summary>
              <div class="rs-info-body"><p id="rs-window"></p><p id="rs-notes"></p></div>
            </details>
          </div>
          <div id="rs-export-menu">
            <button id="rs-export" title="导出所选时间范围内的全部账号">${panelIcon('list')}导出汇总</button>
            <button id="rs-export-details" title="导出所选时间范围内的回复明细">${panelIcon('replies')}导出明细</button>
          </div>
        </div>`;
      const hint=panel.querySelector('#rs-profile-hint');
      hint.addEventListener('click', event => {
        const actor = ownHandle();
        if (!actor || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void navigateProfile(actor);
      });
      const field=view.querySelector('#rs-find-input');
      let searchDelay;
      field.oninput=()=>{clearTimeout(searchDelay);searchDelay=setTimeout(paint,150);};
      const detailTitle=view.querySelector('#rs-detail-count');
      const showExport=attachMenu(panel.querySelector('#rs-download'),view.querySelector('#rs-export-menu'));
      detailTitle.oncontextmenu=e=>{e.preventDefault();e.stopPropagation();showExport(e);};
      const timeline=document.createElement('div');
      timeline.className='xa-page';timeline.id='page-timeline';timeline.dataset.page='timeline';timeline.hidden=true;
      timeline.setAttribute('role','tabpanel');timeline.setAttribute('aria-labelledby','xa-gear');
      timeline.innerHTML=`
        <div class="buttons"><h3>首页时间线</h3></div>
        <p class="sub">更改会自动保存。刷新 X 首页后生效，个人主页和帖子详情不受影响。</p>
        <div id="rs-timeline-settings">
          <h4>筛选作者</h4>
          <label class="setting" for="rs-only-marked">
            <span>只看近期互动账号<small>仅保留统计范围内回复过我的作者</small></span>
            <input type="checkbox" id="rs-only-marked">
          </label>
          <label class="setting" for="rs-only-quota">
            <span>仅看有回复额度的作者<small>对方回我 0、1、2 次及以上时，我可分别回复 1、2、3 次</small></span>
            <input type="checkbox" id="rs-only-quota">
          </label>
          <div class="setting">
            <label for="rs-only-history">只看历史回复过我的作者<small>使用全部历史记录</small></label>
            <label class="condition">至少 <input id="rs-history-min" aria-label="历史回复最低次数" type="number" min="1" step="1" value="1" disabled> 次</label>
            <input type="checkbox" id="rs-only-history">
          </div>
          <h4>发帖时间</h4>
          <div class="setting">
            <label for="rs-only-recent">只看近期帖子<small>按发布时间筛选</small></label>
            <label class="condition">近 <input id="rs-timeline-hours" type="number" min="0" step="any" value="1" disabled aria-label="时间线最近多少小时"> 小时</label>
            <input type="checkbox" id="rs-only-recent">
          </div>
          <label class="setting" for="rs-sort-time">
            <span>最新优先<small>按时间从新到旧排列</small></span>
            <input type="checkbox" id="rs-sort-time">
          </label>
        </div>
        <p id="timeline-message" role="status"></p>`;
      const columns=view.querySelectorAll('.rs-table thead th');
      columns[0].textContent='昵称 / ID';
      columns[0].closest('table').classList.add('rs-summary-table');
      columns[1].textContent='他回';columns[1].title='他回复我的主帖次数';
      const outgoingColumn=document.createElement('th');outgoingColumn.textContent='我回';outgoingColumn.title='我回复他的主帖次数';columns[1].after(outgoingColumn);
      const activityColumn=document.createElement('th');
      const activityButton=document.createElement('button');
      activityButton.type='button';
      activityButton.id='rs-sort-activity';
      activityButton.textContent='活跃 ↕';
      activityButton.title='最近公开发帖或回复日期。点击依次切换最近优先、最早优先和默认排序。';
      activityColumn.setAttribute('aria-sort',activitySort);
      activityColumn.append(activityButton);
      outgoingColumn.after(activityColumn);
      const sorts=[[columns[1],'count','他回'],[outgoingColumn,'outgoingCount','我回'],[activityColumn,'lastActiveAt','活跃']];
      for(const [th,key,title] of sorts){
        const btn=th===activityColumn?activityButton:document.createElement('button');th.replaceChildren(btn);
        btn.textContent=title+(th===activityColumn?' ↕':'');btn.title=th.title||activityButton.title;
        btn.onclick=()=>{
          activitySort=sortKey!==key||activitySort==='none'?'descending':activitySort==='descending'?'ascending':'none';sortKey=key;
          for(const [cell,k,label] of sorts){
            const dir=k===key?activitySort:'none';cell.setAttribute('aria-sort',dir);
            cell.firstChild.textContent=label+(dir==='descending'?' ↓':dir==='ascending'?' ↑':k==='lastActiveAt'?' ↕':'');
          }
          paint();activityColumn.closest('.rs-table').scrollTop=0;
        };
      }
      panel.querySelector('.body').append(view,timeline);
      panel.querySelector('#rs-start').onclick=()=>{void collect();};
      panel.querySelector('#rs-outgoing').onclick=()=>{void collectOutgoing();};
      panel.querySelector('#rs-stop').onclick=()=>controller?.abort();
      panel.querySelector('#rs-export').onclick=()=>exportCSV(false);
      panel.querySelector('#rs-export-details').onclick=()=>exportCSV(true);
      panel.querySelector('#rs-detail-section').ontoggle=paint;
      const theme=()=>{
        const rgb=getComputedStyle(document.body).backgroundColor.match(/\d+/g),section=panel.querySelector('section');
        const night=!!rgb && rgb[3]!=='0' && +rgb[0]<100;
        if(section.classList.contains('night')!==night){section.classList.toggle('night',night);countBadges?.refresh();}
      };
      theme();new MutationObserver(theme).observe(document.body,{attributes:true,attributeFilter:['style','class']});
      let saveRevision=0;
      async function persistPreference(keyForActor,value,message) {
        const actor=ownHandle(), revision=++saveRevision;
        let saved=false;
        try {if(actor)saved=await stateStore.set(keyForActor(actor),JSON.stringify(value));} catch {}
        if(revision!==saveRevision || actor!==ownHandle())return;
        uiMessage=saved?message:'设置未保存，刷新后可能丢失，请重试。';
        updateMessage();
      }
      const applyRange=()=>{
        const input=panel.querySelector('#rs-hours'),all=panel.querySelector('#rs-all-history').checked;
        const value=Number(input.value);
        input.setCustomValidity(!all && (!Number.isFinite(value) || value<=0)?'请输入大于0的小时数':'');
        if (!input.checkValidity()) {input.reportValidity();return;}
        settings={...settings,hours:Number.isFinite(value) && value>0?value:settings.hours,all};input.disabled=all;
        void persistPreference(settingsKey,settings,'统计范围已保存。');
        viewToken=null;paint();
      };
      panel.querySelector('#rs-hours').onchange=applyRange;
      panel.querySelector('#rs-all-history').onchange=applyRange;
      panel.querySelector('#rs-list-filter').onchange=event=>{
        onlyUnreplied=event.target.value==='outgoing';
        onlyNotRepliedMe=event.target.value==='incoming';
        if(onlyNotRepliedMe && muteSyncStatus==='error')muteSyncStatus='';
        paint();
        void persistPreference(uiFilterKey,{onlyUnreplied,onlyNotRepliedMe},'名单筛选已保存。');
      };
      for(const [selector,field] of [['#rs-only-marked','onlyMarked'],['#rs-only-history','onlyHistorical'],['#rs-only-quota','onlyQuota'],['#rs-sort-time','sortByTime']]){
        panel.querySelector(selector).onchange=event=>{
          settings[field]=event.target.checked;
          if(field==='onlyHistorical')panel.querySelector('#rs-history-min').disabled=!settings.onlyHistorical;
          void persistPreference(settingsKey,settings,'首页时间线设置已保存，刷新首页后生效。');
        };
      }
      panel.querySelector('#rs-history-min').onchange=event=>{
        const input=event.target;
        if(!Number.isSafeInteger(input.valueAsNumber) || input.valueAsNumber<1){input.value=settings.historyMin || 1;return;}
        settings.historyMin=input.valueAsNumber;
        void persistPreference(settingsKey,settings,'首页时间线设置已保存，刷新首页后生效。');
      };
      const applyTimelineRange=()=>{
        const check=panel.querySelector('#rs-only-recent'),input=panel.querySelector('#rs-timeline-hours'),value=Number(input.value);
        input.disabled=!check.checked;
        input.setCustomValidity(check.checked && (!Number.isFinite(value) || value<=0)?'请输入大于0的小时数':'');
        if(!input.checkValidity()){input.reportValidity();return;}
        settings={...settings,onlyRecent:check.checked,timelineHours:Number.isFinite(value) && value>0?value:settings.timelineHours};
        void persistPreference(settingsKey,settings,'首页时间线设置已保存，刷新首页后生效。');
      };
      panel.querySelector('#rs-only-recent').onchange=applyTimelineRange;
      panel.querySelector('#rs-timeline-hours').onchange=applyTimelineRange;
      refresh();paint();
      window.addEventListener('x-assistant-tick',refresh);
      document.addEventListener('visibilitychange',()=>{if(!document.hidden){refresh();paint();}});
      countBadges=installReplyCountBadges(visibleSnapshot,()=>snapshot,(handle,actor)=>liveRelationships.get(`${actor}/${handle}`),()=>settings.onlyQuota===true,()=>settings.onlyHistorical?(settings.historyMin || 1):0);
      ownPostFilter=installOwnPostUnrepliedFilter(visibleSnapshot);
    }
    window.addEventListener('storage',event=>{
      if (!panel) return;
      if(event.key===mutedKey(ownHandle()) && mutedActor===ownHandle()) {
        useMutedAccounts(readMutedAccounts(mutedActor));paint();return;
      }
      if(event.key===uiFilterKey(ownHandle())){restoreUiFilter(ownHandle());paint();return;}
      if(event.key===outgoingKey(ownHandle()) && snapshot?.actor===ownHandle()) {
        mergeRemoteOutgoing(ownHandle(),readOutgoingJournal(ownHandle()));return;
      }
      if (!active && [key(ownHandle()),outgoingKey(ownHandle()),settingsKey(ownHandle())].includes(event.key)) {snapshotActor='';refresh();countBadges?.refresh();}
    });
    window.addEventListener('pagehide',()=>{flushOutgoingSaves();if(activitySaveTimer){clearTimeout(activitySaveTimer);activitySaveTimer=null;save();}if(active && snapshot){snapshot.status='partial';addNote('页面关闭或刷新，采集未完成。');save();}controller?.abort();});
    return {navigateProfile,collect,collectOutgoing,observe,getSnapshot:()=>snapshot,getVisibleSnapshot:visibleSnapshot,refresh,mount,paint,refreshBadges:()=>countBadges?.refresh()};
  }

  // Start browser integration.
  replyStatistics = installReplyStatistics();
  installNetworkReader();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildPanel, { once: true });
  else buildPanel();
  function installViewCounts() {
    const style=document.createElement('style');
    style.textContent=`
      .xa-views a{display:inline-flex;align-items:center;text-decoration:none;white-space:nowrap;line-height:20px}
      .xa-views svg{fill:currentColor;overflow:visible}
      .xa-views a>span>span{padding-inline:4px}
      .xa-views a:hover,.xa-views a:focus-visible{color:#1d9bf0!important}
      .xa-views a:hover svg,.xa-views a:focus-visible svg{background:#1d9bf01a;border-radius:50%;box-shadow:0 0 0 8px #1d9bf01a}
    `;
    document.head.append(style);
    const format=new Intl.NumberFormat(document.documentElement.lang||'en',{notation:'compact',maximumFractionDigits:1});
    function draw(a) {
      const old=a.querySelector('.xa-views');
      const url=a.querySelector('time')?.closest('a')?.pathname;
      const id=url?.match(/\/status\/(\d+)\/?$/)?.[1];
      const reply=a.querySelector('[data-testid="reply"]'),group=reply?.closest('[role="group"]');
      const like=group && [...group.children].find(c=>c.querySelector('[data-testid="like"],[data-testid="unlike"]'));
      if(!id || !like || group.querySelector('a[href*="/analytics"]:not(.xa-views a)') || /浏览量|次查看|views?\b/i.test(group.ariaLabel||'')){old?.remove();return;}
      let f=a[Object.keys(a).find(k=>k.startsWith('__reactFiber'))],count;
      for(let i=0;f && i<40;i++,f=f.return){
        const t=f.memoizedProps?.tweet;
        if((t?.id_str||t?.rest_id||t?.legacy?.id_str)===id && t.views?.count!=null){count=String(t.views.count);break;}
      }
      if(!/^\d+$/.test(count)){old?.remove();return;}
      const sample=reply.querySelector('[dir]')||reply;
      const number=group.querySelector('[data-testid="app-text-transition-container"] span span');
      const css=getComputedStyle(sample),digits=number && getComputedStyle(number);
      const font=digits?.font || `${css.fontWeight} ${parseFloat(css.fontSize)*13/15}px/${parseFloat(css.fontSize)*16/15}px ${css.fontFamily}`;
      const key=[id,count,css.color,css.fontSize,font].join('/');
      if(old?.dataset.key===key && old.previousElementSibling===like)return;
      old?.remove();
      const box=document.createElement('div');
      box.className=like.className+' xa-views';
      box.dataset.key=key;
      const link=document.createElement('a');
      link.href=url+'/analytics';
      link.addEventListener('click',event=>{
        event.stopPropagation();
        if(event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)return;
        event.preventDefault();
        let f=link.closest('article');
        f=f?.[Object.keys(f).find(k=>k.startsWith('__reactFiber'))];
        for(;f;f=f.return){
          const p=f.memoizedProps;
          const router=p?.history || p?.value?.history;
          if(typeof router?.push==='function' && router.goBackThroughModals){
            router.push(link.pathname);
            return;
          }
        }
        window.open(link.href,'_blank','noopener');
      });
      link.title=link.ariaLabel=Number(count).toLocaleString()+' 次查看';
      link.style.color=css.color;
      link.style.font=css.font;
      link.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true" width="18.75" height="18.75"><path d="M8.75 21V3h2v18h-2zM18.5 21V8h2v13h-2zM3.5 21V11h2v10h-2zm10.25 0v-7h2v7h-2z"/></svg><span></span>';
      const label=document.createElement('span');
      label.style.font=font;
      label.style.letterSpacing=digits?.letterSpacing || 'normal';
      label.textContent=format.format(Number(count));
      link.lastChild.append(label);
      box.append(link);
      like.after(box);
    }
    const pending=new Set();
    let frame;
    function queue(a){
      if(!a)return;
      pending.add(a);
      frame ||= requestAnimationFrame(()=>{
        frame=0;
        for(const item of pending)if(item.isConnected)draw(item);
        pending.clear();
      });
    }
    const selector='article[data-testid="tweet"]';
    new MutationObserver(records=>{
      for(const r of records){
        const card=r.target.closest?.(selector);
        if(card){queue(card);continue;}
        for(const n of r.addedNodes)if(n.nodeType===1){
          if(n.matches(selector))queue(n);
          else n.querySelectorAll(selector).forEach(queue);
        }
      }
    }).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['href','aria-label','datetime']});
    document.querySelectorAll(selector).forEach(queue);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',installViewCounts,{once:true});
  else installViewCounts();
})();
