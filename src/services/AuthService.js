import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
import axios from 'axios';
import Argon2 from 'react-native-argon2';
import { Alert, Platform, DeviceEventEmitter } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import NetworkQueue from './NetworkQueue';
import { logLiteEvent, EV_SERVER_CONNECT_SUCCESS } from './liteAnalytics';

axios.defaults.timeout = 60000; // Global 60s fallback to prevent native Java SocketTimeout popups
NetworkQueue.setupInterceptors(axios);

const TOKEN_KEY = 'lomo_auth_token';
const SERVER_KEY = 'lomo_server_url';
const REMOTE_SERVER_KEY = 'lomo_remote_server_url';
const LOCAL_SERVER_KEY = 'lomo_local_server_url';
const USERNAME_KEY = 'lomo_username';
const SERVER_NAME_KEY = 'lomo_server_name';
const WEBP_PREVIEW_KEY = 'lomo_webp_preview';
const SERVER_UUID_KEY = 'lomo_server_uuid';
const USER_ID_KEY = 'lomo_user_id';

const SALT_POSTFIX = '@lomorage.lomoware';

const stringToHex = (str) => {
  let hex = '';
  for (let i = 0; i < str.length; i++) {
    const charCode = str.charCodeAt(i);
    hex += charCode.toString(16).padStart(2, '0');
  }
  return hex;
};

const stringToBase64 = (str) => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  let encoded = '';
  for (let i = 0; i < str.length; i += 3) {
    const char1 = str.charCodeAt(i);
    const char2 = str.charCodeAt(i + 1);
    const char3 = str.charCodeAt(i + 2);

    const byte1 = char1 >> 2;
    const byte2 = ((char1 & 3) << 4) | (char2 >> 4);
    const byte3 = ((char2 & 15) << 2) | (char3 >> 6);
    const byte4 = char3 & 63;

    encoded += chars.charAt(byte1);
    encoded += chars.charAt(byte2);
    encoded += isNaN(char2) ? '=' : chars.charAt(byte3);
    encoded += isNaN(char3) ? '=' : chars.charAt(byte4);
  }
  return encoded;
};

const hashPassword = async (username, password) => {
    try {
        // react-native-argon2 exports the argon2 function as the default
        const result = await Argon2(password, username + SALT_POSTFIX, {
            mode: 'argon2id',
            hashLength: 32,
            iterations: 3,
            memory: 4096, // 4 MB, matching iOS default
            parallelism: 1, // 1 thread, matching iOS default
        });
        console.log('Argon2 hash result keys:', Object.keys(result));
        
        // The server expects the Hex-encoded version of the full Argon2 encoded string
        // including the $argon2id... prefix, followed by a null terminator '00'.
        const hexHash = stringToHex(result.encodedHash) + '00';
        return hexHash;
    } catch (error) {
        console.error('Argon2 hash error:', error);
        throw new Error('Password processing failed');
    }
}

const formatServerUrl = (address) => {
  if (!address) return address;
  if (address.startsWith('http')) return address;
  
  // Check if it's an IPv4, IPv6, localhost, or .local address
  const isLocalOrIp = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]+)?$/.test(address) || 
                      /^\[?[0-9a-fA-F:]+\]?(?::[0-9]+)?$/.test(address) || 
                      /^localhost(?::[0-9]+)?$/.test(address) ||
                      /\.local(?::[0-9]+)?$/.test(address);
                      
  // If it has a port that is NOT 443, default to http
  const portMatch = address.match(/:([0-9]+)$/);
  const hasNonHttpsPort = portMatch && portMatch[1] !== '443';
                      
  return (isLocalOrIp || hasNonHttpsPort) ? `http://${address}` : `https://${address}`;
};

const DISK_LOOKUP_TIMEOUT_MS = 8000;

class AuthService {
  constructor() {
    this.token = null;
    // Bumped on every sign-in and sign-out: answers to requests from an earlier one are dropped.
    this._session = 0;
    this.serverUrl = null;
    this.remoteUrl = null;
    this.localUrl = null;
    this.serverName = null;
    // Whether the server pre-generates previews as WebP (its /system WebpPreview flag).
    // Persisted so preview URLs are stable across launches and hit the image cache.
    this.webpPreview = false;
    this.isProbing = false;
    this.isShowingProbeAlert = false;
    this._isShowingSessionAlert = false;
    this._onSessionExpired = null;
    this._lastNetType = null;

    // Use system-level network change events for instant, reliable switching
    NetInfo.addEventListener((state) => {
        const netType = state.type; // 'wifi', 'cellular', 'none', etc.
        const isConnected = state.isConnected;

        if (!isConnected || !this.isAuthenticated()) {
            this._lastNetType = netType;
            return;
        }

        const typeChanged = netType !== this._lastNetType;
        this._lastNetType = netType;

        if (!typeChanged) return; // Same network type, no need to probe

        console.log(`[AuthService] Network type changed to "${netType}", re-evaluating best connection...`);

        if (netType === 'wifi') {
            // Switched to Wi-Fi → immediately probe local URL first
            this.determineBestConnection();
        } else if (netType === 'cellular') {
            // Switched to cellular → local won't work, fall back to remote
            if (this.remoteUrl) {
                console.log('[AuthService] Switched to cellular, switching to remote URL.');
                this.updateServerUrl(this.remoteUrl);
            }
        } else {
            this.determineBestConnection();
        }
    });
  }

  async getDeviceId() {
    let deviceId = await SecureStore.getItemAsync('lomo_device_id');
    if (!deviceId) {
      const uuid = Crypto.randomUUID();
      const platform = Platform.OS === 'ios' ? 'ios' : 'android';
      deviceId = `${platform}-lomo-mobile-${uuid}`;
      await SecureStore.setItemAsync('lomo_device_id', deviceId);
    }
    return deviceId;
  }

  /**
   * Register a callback for when a 401 is detected.
   * AuthContext will call this to hook up logout + navigate to login.
   */
  setOnSessionExpired(callback) {
    this._onSessionExpired = callback;
  }


  async init() {
    try {
      this.token = await SecureStore.getItemAsync(TOKEN_KEY);
      this.serverUrl = await SecureStore.getItemAsync(SERVER_KEY);
      this.remoteUrl = await SecureStore.getItemAsync(REMOTE_SERVER_KEY);
      this.localUrl = await SecureStore.getItemAsync(LOCAL_SERVER_KEY);
      this.serverName = await SecureStore.getItemAsync(SERVER_NAME_KEY);
      this.webpPreview = (await SecureStore.getItemAsync(WEBP_PREVIEW_KEY)) === '1';
      this.username = await SecureStore.getItemAsync(USERNAME_KEY);
      this.serverUuid = await SecureStore.getItemAsync(SERVER_UUID_KEY);
      this.userId = await SecureStore.getItemAsync(USER_ID_KEY);
      
      if (this.isAuthenticated()) {
          this.determineBestConnection();
      }
      return this.isAuthenticated();
    } catch (e) {
      console.error('Failed to initialize auth state', e);
      return false;
    }
  }

  formatUrl(address) {
      return formatServerUrl(address);
  }

  checkIOSATS(url) {
      if (Platform.OS !== 'ios') return { valid: true };
      if (!url) return { valid: true };
      if (url.startsWith('https://')) return { valid: true };
      
      const domainPart = url.replace('http://', '');
      const isLocalOrIp = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]+)?$/.test(domainPart) || 
                          /^\[?[0-9a-fA-F:]+\]?(?::[0-9]+)?$/.test(domainPart) || 
                          /^localhost(?::[0-9]+)?$/.test(domainPart) ||
                          /\.local(?::[0-9]+)?$/.test(domainPart);
                          
      if (!isLocalOrIp) {
          return {
              valid: false,
              message: "Apple iOS strict security policy (ATS) blocks plain HTTP connections to public domains. Please configure HTTPS for your domain, or use your local IP address instead."
          };
      }
      return { valid: true };
  }

  async setRemoteUrl(url) {
      this.remoteUrl = url;
      if (url) {
          await SecureStore.setItemAsync(REMOTE_SERVER_KEY, url);
      } else {
          await SecureStore.deleteItemAsync(REMOTE_SERVER_KEY);
      }
  }

  async setLocalUrl(url) {
      this.localUrl = url;
      if (url) {
          await SecureStore.setItemAsync(LOCAL_SERVER_KEY, url);
      } else {
          await SecureStore.deleteItemAsync(LOCAL_SERVER_KEY);
      }
  }

  async determineBestConnection() {
      // One sign-in for the whole probe: once the user signs in again (possibly to another
      // server), nothing this probe finds may change where the app connects.
      const session = this._session;
      // 1. Try Local URL first
      if (this.localUrl) {
          try {
             const controller = new AbortController();
             const timeoutId = setTimeout(() => controller.abort(), 800); // Reduced to 800ms for faster fallback
             const response = await fetch(`${this.localUrl}/system`, { method: 'GET', signal: controller.signal });
             clearTimeout(timeoutId);
             if (response.status === 200 && session === this._session) {
                 await this.updateServerUrl(this.localUrl);
                 await this.applySystemInfo(await response.json().catch(() => null), session);
                 return true;
             }
          } catch(e) {}
      }
      if (session !== this._session) return false;

      // 2. If Local URL failed, fire off a background mDNS probe in case the IP changed
      // We don't await this so we don't block the Remote URL fallback below
      this.autoProbe().catch(console.error);

      // 3. Fallback to Remote URL immediately
      if (this.remoteUrl) {
          try {
             const controller = new AbortController();
             const timeoutId = setTimeout(() => controller.abort(), 3000);
             const response= await fetch(`${this.remoteUrl}/system`, { method: 'GET', signal: controller.signal });
             clearTimeout(timeoutId);
             if (response.status === 200 && session === this._session) {
                 await this.updateServerUrl(this.remoteUrl);
                 await this.applySystemInfo(await response.json().catch(() => null), session);
                 return true;
             }
          } catch(e) {}
      }
      
      return false;
  }

  supportsWebpPreview() {
    return this.webpPreview;
  }

  /**
   * Records capabilities from a /system response. The server pre-generates previews in one
   * codec only (WebP unless lomod runs with --use-jpg); requesting the other one makes it
   * transcode the original on demand, which is slow and memory-hungry on a Raspberry Pi.
   */
  // `session`: this._session when the /system request was made. An answer to a request from an
  // earlier sign-in (possibly another server) is ignored, or it would tie this account to that
  // server's id.
  async applySystemInfo(info, session = this._session) {
    if (!info || typeof info !== 'object') return;
    if (session !== this._session) return;
    if (typeof info.UUID === 'string' && info.UUID && info.UUID !== this.serverUuid) {
      this.serverUuid = info.UUID;
      try {
        await SecureStore.setItemAsync(SERVER_UUID_KEY, info.UUID);
      } catch (e) {
        console.warn('[AuthService] Failed to persist server id', e);
      }
    }
    const webp = info.WebpPreview === true;
    if (webp === this.webpPreview) return;
    this.webpPreview = webp;
    try {
      await SecureStore.setItemAsync(WEBP_PREVIEW_KEY, webp ? '1' : '0');
    } catch (e) {
      console.warn('[AuthService] Failed to persist preview codec', e);
    }
  }

  // Which account on which server this is: the server's own id (/system UUID, the same at its
  // home and remote address) and the user's id from the login answer (Userid). Stays the same
  // across sign-ins, unlike the token. A sign-in from before the app kept Userid falls back to
  // the exact user name (unique on a server; "Alice" and "alice" are two accounts). Null until
  // known. For data kept per account on the phone.
  // Changes on every sign-in and sign-out; work started in one compares it before applying results.
  getSession() {
    return this._session;
  }

  getAccountId() {
    if (!this.token || !this.serverUuid) return null;
    if (this.userId) return `${this.serverUuid}|id:${this.userId}`;
    if (this.username) return `${this.serverUuid}|name:${this.username}`;
    return null;
  }

  async refreshSystemInfo() {
    if (!this.serverUrl) return;
    try {
      const session = this._session;
      const response = await axios.get(`${this.serverUrl}/system`, { timeout: 5000, skipQueue: true });
      if (response.status === 200) {
        await this.applySystemInfo(response.data, session);
      }
    } catch (e) {
      console.log('[AuthService] Failed to fetch /system:', e.message);
    }
  }

  getServerName() {
    return this.serverName;
  }

  getRemoteUrl() {
    return this.remoteUrl;
  }

  getLocalUrl() {
    return this.localUrl;
  }

  async updateServerUrl(url, name = null) {
      if (this.serverUrl === url && (!name || this.serverName === name)) return;
      
      this.serverUrl = url;
      await SecureStore.setItemAsync(SERVER_KEY, url);
      if (name) {
          this.serverName = name;
          await SecureStore.setItemAsync(SERVER_NAME_KEY, name);
      }
      console.log(`[AuthService] Server URL updated to: ${url}`);
      DeviceEventEmitter.emit('onServerUrlChanged', url);
  }

  // The id a server reports at /system (see applySystemInfo), null when it doesn't answer or is
  // too old to have one. fetch() instead of axios bypasses our interceptors, and no token is
  // sent: this may be somebody else's server.
  async _probeServer(url) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch(`${url}/system`, { method: 'GET', signal: controller.signal });
      const info = response.status === 200 ? await response.json().catch(() => null) : null;
      return { reachable: true, uuid: (info && typeof info.UUID === 'string' && info.UUID) || null };
    } catch (e) {
      console.log(`[AuthService] Auto-probe: ${url} not reachable: ${e.message}`);
      return { reachable: false, uuid: null };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Scans the local network via mDNS and reconnects to the server this account is on.
   * That server is recognised by its id. Another Lomorage server on the same network is never
   * used: it would get this account's token, answer 401, and sign the user out.
   * Only when the id isn't known (an old server) does the stored name decide, or, without a
   * name match, being the only server found.
   * Returns true if the server was found and the URL was updated (or confirmed).
   */
  async autoProbe() {
    if (this.isProbing) return false;
    this.isProbing = true;
    console.log('[AuthService] Starting auto-probe...');
    // As in determineBestConnection: a probe from an earlier sign-in changes nothing.
    const session = this._session;
    const stale = () => session !== this._session;

    try {
      const DiscoveryService = require('./DiscoveryService').default;
      const discovered = await DiscoveryService.scan(5000);
      if (stale()) return false;

      if (discovered.length === 0) {
        console.log('[AuthService] Auto-probe: no Lomorage servers found on network.');
        return false;
      }

      console.log(`[AuthService] Auto-probe: found ${discovered.length} server(s):`, discovered.map(s => s.name));

      const named = this.serverName ? discovered.filter(s => s.name === this.serverName) : [];
      let candidates;
      if (this.serverUuid) {
        // The likeliest first; the id decides.
        candidates = [...named, ...discovered.filter(s => !named.includes(s))];
      } else if (named.length > 0) {
        candidates = named;
      } else {
        candidates = discovered.length === 1 ? discovered : [];
      }

      for (const server of candidates) {
        const { reachable, uuid } = await this._probeServer(server.fullUrl);
        if (stale()) return false;
        if (!reachable) continue;
        if (this.serverUuid && uuid !== this.serverUuid) {
          console.log(`[AuthService] Auto-probe: ${server.fullUrl} is another server, skipping.`);
          continue;
        }
        console.log(`[AuthService] Auto-probe: found our server at ${server.fullUrl}`);
        await this.setLocalUrl(server.fullUrl);
        if (stale()) return false; // signed in again while that was being saved
        await this.updateServerUrl(server.fullUrl, server.name);
        return true;
      }

      console.log('[AuthService] Auto-probe: our server was not found.');
      return false;
    } catch (error) {
      console.error('[AuthService] Auto-probe error:', error);
      return false;
    } finally {
      this.isProbing = false;
    }
  }

  isAuthenticated() {
    return !!this.token && !!this.serverUrl;
  }

  getToken() {
    return this.token;
  }

  getServerUrl() {
    return this.serverUrl;
  }

  async login(serverAddress, username, password, serverName = null) {
    const trimmedServer = serverAddress ? serverAddress.trim() : '';
    const trimmedUsername = username ? username.trim() : '';
    const trimmedPassword = password ? password.trim() : '';

    if (!trimmedServer || !trimmedUsername || !trimmedPassword) {
      throw new Error('Server, username, and password are required');
    }

    try {
      const url = formatServerUrl(trimmedServer);
      
      const atsCheck = this.checkIOSATS(url);
      if (!atsCheck.valid) {
          throw new Error(atsCheck.message);
      }

      this.serverUrl = url;
      this.serverName = serverName;
      // A new sign-in, possibly to another server or account: its ids are read again below, and
      // answers to requests made before this point are not applied to it.
      this._session += 1;
      this.serverUuid = null;
      this.userId = null;
      SecureStore.deleteItemAsync(SERVER_UUID_KEY).catch(() => {});
      SecureStore.deleteItemAsync(USER_ID_KEY).catch(() => {});

      // Hash the password with Argon2id, matching the lomo-ios implementation
      console.log('Hashing password with Argon2id...');
      const hashedPassword = await hashPassword(trimmedUsername, trimmedPassword);
      console.log('Password hashed successfully.');

      // Build Basic auth header: base64(username:hashedPassword:deviceId)
      const deviceId = await this.getDeviceId();
      const credentials = `${trimmedUsername}:${hashedPassword}:${deviceId}`;
      
      // btoa is not available in React Native, use a simple base64 alternative
      const base64Credentials = stringToBase64(credentials);

      console.log('Sending GET /login request...');
      const response = await axios.get(`${url}/login`, {
        headers: {
          Authorization: `Basic ${base64Credentials}`,
        },
      });

      console.log('Login response data:', JSON.stringify(response.data));

      // iOS parses: Token and Userid from response (capital T)
      if (response.status === 200 && response.data && response.data.Token) {
        this.token = response.data.Token;
        if (response.data.Userid !== undefined && response.data.Userid !== null && response.data.Userid !== '') {
          this.userId = String(response.data.Userid);
          await SecureStore.setItemAsync(USER_ID_KEY, this.userId);
        }
        
        await SecureStore.setItemAsync(TOKEN_KEY, this.token);
        
        // Save user's explicit input as remote URL unless it's clearly a private IP
        const isLocalOrIp = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]+)?$/.test(trimmedServer) || 
                            /^\[?[0-9a-fA-F:]+\]?(?::[0-9]+)?$/.test(trimmedServer) || 
                            /^localhost(?::[0-9]+)?$/.test(trimmedServer) ||
                            /\.local(?::[0-9]+)?$/.test(trimmedServer);
        if (isLocalOrIp) {
            await this.setLocalUrl(this.serverUrl);
        } else {
            await this.setRemoteUrl(this.serverUrl);
        }
        
        await SecureStore.setItemAsync(SERVER_KEY, this.serverUrl);
        await SecureStore.setItemAsync(USERNAME_KEY, trimmedUsername);
        this.username = trimmedUsername;
        if (this.serverName) {
            await SecureStore.setItemAsync(SERVER_NAME_KEY, this.serverName);
        }
        await this.refreshSystemInfo();
        logLiteEvent(EV_SERVER_CONNECT_SUCCESS, { method: 'login' }).catch(() => {});
        
        return true;
      } else {
        console.error('Unexpected response:', JSON.stringify(response.data));
        throw new Error('Invalid response from server');
      }
    } catch (error) {
      this.token = null;
      this.serverUrl = null;
      if (error.response) {
        console.error('Server response status:', error.response.status);
        console.error('Server response data:', JSON.stringify(error.response.data));
        if (error.response.status === 401) {
          throw new Error('Invalid username or password');
        }
      }
      console.error('Login error:', error.message);
      throw new Error(error.message || 'Failed to connect to server');
    }
  }

  // `signal` lets the caller cancel a lookup that went stale (the address was edited again).
  // These lookups are speculative, so they time out quickly and never trigger the
  // "Connection Lost" failover dialog: a miss while someone is still typing is expected.
  async getAvailableDisks(serverAddress, { signal } = {}) {
    if (!serverAddress) throw new Error('Server address is required');
    const url = formatServerUrl(serverAddress);
    
    try {
      console.log(`Fetching available disks from: ${url}/mount`);
      const headers = {};
      if (this.token) {
        headers['Authorization'] = `token=${this.token}`;
      }
      const response = await axios.get(`${url}/mount`, {
        headers,
        signal,
        timeout: DISK_LOOKUP_TIMEOUT_MS,
        skipAutoProbe: true,
      });
      
      if (response.status === 200 && Array.isArray(response.data)) {
        return response.data.map(d => ({
          name: d.Dir,
          freeSize: d.FreeSize, // In MB
          totalSize: d.TotalSize,
          error: d.Error
        })).filter(d => !d.error);
      }
      return [];
    } catch (error) {
      if (axios.isCancel(error)) throw error;
      console.error('Failed to get disks:', error.message);
      throw new Error('Could not connect to server to fetch storage info', { cause: error });
    }
  }

  async getServerVersion() {
    if (!this.serverUrl) return 'Unknown';
    try {
      const session = this._session;
      const response = await axios.get(`${this.serverUrl}/system`, {
         headers: this.token ? { 'Authorization': `token=${this.token}` } : {}
      });
      if (response.status === 200) {
         await this.applySystemInfo(response.data, session);
      }
      if (response.status === 200 && response.data && response.data.LomodVersion) {
         return response.data.LomodVersion;
      }
    } catch (e) {
      console.log('Failed to fetch server version:', e.message);
    }
    return 'Unknown';
  }

  async register(serverAddress, username, password, homedir, nickName = "", autoLogin = true, serverName = null) {
    const trimmedServer = serverAddress ? serverAddress.trim() : '';
    const trimmedUsername = username ? username.trim() : '';
    const trimmedPassword = password ? password.trim() : '';
    const trimmedHomedir = homedir ? homedir.trim() : '';

    if (!trimmedServer || !trimmedUsername || !trimmedPassword || !trimmedHomedir) {
      throw new Error('All fields are required');
    }

    try {
      const url = formatServerUrl(trimmedServer);
      const hashedPassword = await hashPassword(trimmedUsername, trimmedPassword);

      const payload = {
        Name: trimmedUsername,
        Password: hashedPassword,
        NickName: nickName,
        HomeDir: trimmedHomedir,
        BotUser: false
      };

      console.log('Registering user at:', `${url}/user`);
      const headers = {
        'Authorization': `token=${this.token || ''}`
      };
      const response = await axios.post(`${url}/user`, payload, { headers });

      if (response.status === 200) {
        if (autoLogin) {
            console.log('Registration successful, logging in...');
            return await this.login(trimmedServer, trimmedUsername, trimmedPassword, serverName);
        }
        return true;
      } else {
        throw new Error('Server returned an error during registration');
      }
    } catch (error) {
      const data = error.response?.data;
      const serverText = typeof data === 'string' ? data : data?.text;
      // lomod answers an existing name with 400 "Requested resource Exist" (older builds: 409).
      const alreadyExists = error.response?.status === 409 || /Requested resource Exist/i.test(serverText || '');
      if (alreadyExists) {
        if (autoLogin) {
          // Most often this is the same person tapping again after their account was in fact
          // created; if the password matches, just sign them in.
          try {
            return await this.login(trimmedServer, trimmedUsername, trimmedPassword, serverName);
          } catch (loginError) {
            console.warn('Sign-in after "already exists" failed:', loginError.message);
          }
        }
        throw new Error(autoLogin
          ? "That name is already taken on this computer. If it's your account, sign in with its password instead."
          : 'That name is already taken on this computer. Please choose another one.');
      }
      if (!error.response) throw error; // network / validation errors already read fine

      console.error('Registration error:', error.response.status, data);
      throw new Error(serverText ? `Couldn't create the account: ${serverText}` : "Couldn't create the account. Please try again.");
    }
  }

  async logout() {
    this.token = null;
    this._session += 1;
    try {
      await SecureStore.deleteItemAsync(TOKEN_KEY);
      // We keep serverUrl and username for convenience on next login
    } catch (e) {
      console.error('Error clearing secure store', e);
    }
  }

  // Where this account's original photos live on the Lomorage computer, e.g.
  // "C:\Users\me\Pictures\Lomorage\alice\Photos\master" (lomod keeps originals in
  // <home dir>/Photos/master/<year>). Null when it can't be read; it is only shown as a hint.
  async getOriginalsLocation() {
    if (!this.serverUrl || !this.token) return null;
    try {
      const username = await SecureStore.getItemAsync(USERNAME_KEY);
      const response = await axios.get(`${this.serverUrl}/user`, {
        headers: { 'Authorization': `token=${this.token}` },
        timeout: 5000,
        skipAutoProbe: true,
      });
      const me = (response.data?.Users || []).find((u) => u.Name?.toLowerCase() === username?.toLowerCase());
      if (!me?.HomeDir) return null;
      const sep = me.HomeDir.includes('\\') ? '\\' : '/';
      return [me.HomeDir.replace(/[/\\]+$/, ''), 'Photos', 'master'].join(sep);
    } catch (e) {
      console.log('[AuthService] Could not read the originals location:', e.message);
      return null;
    }
  }

  async deleteAccount() {
    if (!this.serverUrl || !this.token) {
      throw new Error('Not authenticated');
    }
    const username = await SecureStore.getItemAsync(USERNAME_KEY);
    if (!username) {
      throw new Error('Username not found');
    }
    try {
      console.log(`Deleting user account for ${username} at ${this.serverUrl}/user/${username}`);
      const response = await axios.delete(`${this.serverUrl}/user/${username}`, {
        headers: { 'Authorization': `token=${this.token}` }
      });
      if (response.status === 200) {
        console.log('Account deleted successfully');
        return true;
      } else {
        throw new Error('Server returned an error during account deletion');
      }
    } catch (error) {
      console.error('Delete account error:', error.message);
      throw new Error(error.message || 'Failed to delete account');
    }
  }
}

const authService = new AuthService();

// Axios Interceptor for Interactive Re-Probing
axios.interceptors.response.use(
    response => response,
    async (error) => {
        const originalRequest = error.config;

        // Only trigger on network errors or timeouts, and only once per request
        const isNetworkError = !error.response && (
            error.code === 'ECONNABORTED' ||
            error.message?.includes('Network Error') ||
            error.code === 'ETIMEDOUT'
        );

        // Guard: skip if already retried, if we're currently probing (avoid loop),
        // or if we're already showing an alert, or if the request is configured to skip auto-probing
        if (isNetworkError &&
            originalRequest &&
            !originalRequest._retry &&
            !originalRequest.skipAutoProbe &&
            !authService.isProbing &&
            !authService.isShowingProbeAlert) {
            authService.isShowingProbeAlert = true;

            return new Promise((resolve, reject) => {
                const attemptSilentFailover = async () => {
                    console.log('[AuthService] Network error, attempting silent dual-connection failover...');
                    const success = await authService.determineBestConnection();
                    if (success) {
                        originalRequest._retry = true;
                        const newBaseUrl = authService.getServerUrl();
                        
                        let relativePath = originalRequest.url;
                        if (relativePath.startsWith('http')) {
                            const match = relativePath.match(/^https?:\/\/[^\/]+(\/.*)$/);
                            relativePath = match ? match[1] : '/';
                        }
                        if (!relativePath.startsWith('/')) relativePath = '/' + relativePath;
                        
                        originalRequest.url = newBaseUrl + relativePath;
                        originalRequest.baseURL = newBaseUrl;
                        console.log(`[AuthService] Retrying request silently at: ${originalRequest.url}`);
                        try {
                            const resp = await axios(originalRequest);
                            resolve(resp);
                        } catch (e) {
                            reject(e);
                        }
                        return true;
                    }
                    return false;
                };

                attemptSilentFailover().then(success => {
                    if (success) return;
                    
                    authService.isShowingProbeAlert = true;
                    Alert.alert(
                        "Connection Lost",
                        "We couldn't reach your Lomorage server. Tap \"Re-scan\" to search for it on your local network.",
                        [
                            {
                                text: "Cancel",
                                style: "cancel",
                                onPress: () => {
                                    authService.isShowingProbeAlert = false;
                                    reject(error);
                                }
                            },
                            {
                                text: "Re-scan Network",
                                onPress: async () => {
                                    const found = await authService.autoProbe();
                                    authService.isShowingProbeAlert = false;
                                    if (found) {
                                        originalRequest._retry = true;
                                        const newBaseUrl = authService.getServerUrl();
                                        
                                        let relativePath = originalRequest.url;
                                        if (relativePath.startsWith('http')) {
                                            const match = relativePath.match(/^https?:\/\/[^\/]+(\/.*)$/);
                                            relativePath = match ? match[1] : '/';
                                        }
                                        if (!relativePath.startsWith('/')) relativePath = '/' + relativePath;
                                        
                                        originalRequest.url = newBaseUrl + relativePath;
                                        originalRequest.baseURL = newBaseUrl;
                                        resolve(axios(originalRequest));
                                    } else {
                                        reject(error);
                                    }
                                }
                            }
                        ]
                    );
                });
            });
        }

        return Promise.reject(error);
    }
);

// The token a request was sent with (Authorization "token=..." or ?token=), null if none.
export function tokenOfRequest(config) {
    if (!config) return null;
    const headers = config.headers || {};
    const auth = typeof headers.get === 'function' ? headers.get('Authorization') : (headers.Authorization || headers.authorization);
    const fromHeader = /(?:^|[\s,;])token=([^\s,;&]+)/.exec(String(auth || ''));
    if (fromHeader) return fromHeader[1];
    const fromUrl = /[?&]token=([^&#]+)/.exec(String(config.url || ''));
    if (fromUrl) return decodeURIComponent(fromUrl[1]);
    const params = config.params || {};
    return params.token ? String(params.token) : null;
}

// Axios Interceptor for Session Expiry (401)
axios.interceptors.response.use(
    response => response,
    async (error) => {
        // A request made with an earlier sign-in's token (still in flight when the user signed out
        // or switched account) says nothing about the current session.
        const sentToken = tokenOfRequest(error.config);
        const stale = sentToken !== null && sentToken !== authService.token;
        if (error.response && error.response.status === 401 && !stale && !authService._isShowingSessionAlert) {
            authService._isShowingSessionAlert = true;
            
            // Instantly log the user out so the screen transitions in the background
            if (authService._onSessionExpired) {
                authService._onSessionExpired();
            }

            Alert.alert(
                "Session Expired",
                "Your login session has expired. Please log in again to continue.",
                [
                    {
                        text: "OK",
                        onPress: () => {
                            authService._isShowingSessionAlert = false;
                        }
                    }
                ]
            );
        }
        return Promise.reject(error);
    }
);

export { formatServerUrl };
export default authService;

