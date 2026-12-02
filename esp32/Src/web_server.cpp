#include "web_server.h"
#include <LittleFS.h>
#include <ArduinoJson.h>
#include <map>
#include <Update.h>
#include "mqtt_manager.h"
#include "led_controller.h"
#include "motor_controller.h"
#include <new>

extern void scheduleRestart(uint32_t delayMs);
extern void scheduleFactoryReset(uint32_t delayMs);
extern void scheduleRuntimeConfigApply();
extern void getFsStatsCached(uint32_t* totalBytes, uint32_t* usedBytes);

void WebServerManager::setOtaActiveCallback(OtaActiveCb cb) { otaActiveCb = cb; }

namespace {
enum class BodyAppendResult {
  Ok = 0,
  BadOffset,
  BadSize,
  TooLarge,
  NoMemory
};

constexpr size_t kDefaultApiBodyLimit = 4096;
constexpr size_t kConfigApiBodyLimit = 16384;

size_t apiBodyLimitForUrl(const String& url) {
  if (url == "/api/config" ||
      url == "/api/config/validate" ||
      url == "/api/motion/profile") {
    return kConfigApiBodyLimit;
  }
  return kDefaultApiBodyLimit;
}

bool isCriticalApiPath(const String& url) {
  return url == "/api/config" ||
         url == "/api/config/validate" ||
         url == "/api/remotes" ||
         url == "/api/fslist" ||
         url == "/api/fs_status" ||
         url == "/api/diagnostics" ||
         url == "/api/control" ||
         url == "/api/move" ||
         url == "/api/gate/calibrate" ||
         url == "/control" ||
         url == "/api/ota/upload" ||
         url == "/api/ota/fs" ||
         url == "/api/factory_reset" ||
         url == "/api/factory-reset" ||
         url == "/api/reboot";
}

bool isPublicUiPath(const String& url) {
  static const char* const assets[] = {
    "/", "/index.html", "/control.html", "/settings.html", "/sensors.html",
    "/remotes.html", "/control.js", "/settings.js", "/sensors.js", "/remotes.js",
    "/script.js", "/webui-core.js", "/motion-phase.js", "/styles.css", "/favicon.ico"
  };
  for (const char* asset : assets) {
    if (url == asset) return true;
  }
  return false;
}


struct BodyBuffer {
  String body;
  size_t total = 0;
  bool badOffset = false;
  // Set once an error response was sent for this request; further body chunks
  // are ignored so we never call request->send() twice.
  bool failed = false;
  // Creation time, used for stale-buffer cleanup.
  unsigned long startMs = 0;
};

struct JsonParseDiag {
  unsigned long lastBadMs = 0;
  size_t lastBadLen = 0;
  char lastBadTag[32] = {0};
  char lastBadErr[48] = {0};
  char lastBadHead[96] = {0};
};

static JsonParseDiag g_jsonParseDiag;
// THREADING: g_bodyBuffers is touched ONLY from the async_tcp task (request /
// body callbacks).  Stale-entry cleanup also runs there (purgeStaleBodyBuffers
// called from getBodyBuffer) - never from loop()/maintenance(), which used to
// race with the web task and could corrupt the map/heap.
static std::map<AsyncWebServerRequest*, BodyBuffer*> g_bodyBuffers;
constexpr unsigned long kBodyBufStaleMs = 8000;
constexpr size_t kBodyBufMaxEntries = 8;

static void copyPrintable(char* dst, size_t dstSize, const char* src, size_t srcLen) {
  if (!dst || dstSize == 0) return;
  size_t out = 0;
  for (size_t i = 0; i < srcLen && out + 1 < dstSize; ++i) {
    char c = src[i];
    if (c >= 0x20 && c <= 0x7E) {
      dst[out++] = c;
    } else {
      dst[out++] = '.';
    }
  }
  dst[out] = '\0';
}

static void setJsonBad(const char* tag, const char* err, size_t len, const String& head) {
  g_jsonParseDiag.lastBadMs = millis();
  g_jsonParseDiag.lastBadLen = len;
  strncpy(g_jsonParseDiag.lastBadTag, tag ? tag : "", sizeof(g_jsonParseDiag.lastBadTag) - 1);
  strncpy(g_jsonParseDiag.lastBadErr, err ? err : "", sizeof(g_jsonParseDiag.lastBadErr) - 1);
  copyPrintable(g_jsonParseDiag.lastBadHead, sizeof(g_jsonParseDiag.lastBadHead), head.c_str(), head.length());
}

void releaseBody(AsyncWebServerRequest* request) {
  auto it = g_bodyBuffers.find(request);
  if (it != g_bodyBuffers.end()) {
    delete it->second;
    g_bodyBuffers.erase(it);
  }
}

// Free buffers of requests whose connection dropped before the body completed
// (ESPAsyncWebServer gives no disconnect callback for those).  Runs in the
// async_tcp task only.
void purgeStaleBodyBuffers(AsyncWebServerRequest* keep) {
  const unsigned long now = millis();
  for (auto it = g_bodyBuffers.begin(); it != g_bodyBuffers.end(); ) {
    if (it->first == keep) { ++it; continue; }
    const unsigned long age = it->second ? (now - it->second->startMs) : ULONG_MAX;
    if (age > kBodyBufStaleMs) {
      delete it->second;
      it = g_bodyBuffers.erase(it);
    } else {
      ++it;
    }
  }
  // Hard cap: drop the oldest entries if still too many.
  while (g_bodyBuffers.size() >= kBodyBufMaxEntries) {
    auto oldest = g_bodyBuffers.end();
    unsigned long oldestAge = 0;
    for (auto it = g_bodyBuffers.begin(); it != g_bodyBuffers.end(); ++it) {
      if (it->first == keep) continue;
      const unsigned long age = it->second ? (now - it->second->startMs) : ULONG_MAX;
      if (oldest == g_bodyBuffers.end() || age > oldestAge) {
        oldest = it;
        oldestAge = age;
      }
    }
    if (oldest == g_bodyBuffers.end()) break;
    delete oldest->second;
    g_bodyBuffers.erase(oldest);
  }
}

BodyBuffer* getBodyBuffer(AsyncWebServerRequest* request, size_t total) {
  auto it = g_bodyBuffers.find(request);
  if (it != g_bodyBuffers.end()) return it->second;
  purgeStaleBodyBuffers(request);
  auto* buf = new (std::nothrow) BodyBuffer();
  if (!buf) return nullptr;
  buf->total = total;
  buf->startMs = millis(); // FIX A4: record creation time
  if (total > 0 && !buf->body.reserve(total + 1)) {
    delete buf;
    return nullptr;
  }
  g_bodyBuffers[request] = buf;
  return buf;
}

BodyAppendResult appendBody(BodyBuffer* buf, const uint8_t* data, size_t len, size_t index, size_t total) {
  if (!buf) return BodyAppendResult::BadSize;
  if (index == 0) {
    buf->body = "";
    buf->badOffset = false;
    buf->total = total;
    if (total > 0 && !buf->body.reserve(total + 1)) return BodyAppendResult::NoMemory;
  }
  if (buf->body.length() != index) {
    buf->badOffset = true;
    return BodyAppendResult::BadOffset;
  }
  if (total > 0 && index + len > total) return BodyAppendResult::BadSize;
  if (!buf->body.reserve(buf->body.length() + len + 1)) return BodyAppendResult::NoMemory;
  // Avoid String::concat(pointer, len) overload ambiguity across cores; append byte-by-byte.
  for (size_t i = 0; i < len; ++i) {
    buf->body += static_cast<char>(data[i]);
  }
  return BodyAppendResult::Ok;
}

// Send the (single) error response for a request and mark it failed.  The map
// entry is kept (body freed) so later chunks of the same request are ignored
// instead of triggering a second send().
void failBody(AsyncWebServerRequest* request, BodyBuffer* buf, int code, const char* json) {
  request->send(code, "application/json", json);
  if (!buf) {
    buf = new (std::nothrow) BodyBuffer();
    if (!buf) return;
    buf->startMs = millis();
    g_bodyBuffers[request] = buf;
  }
  buf->failed = true;
  buf->body = String();
}

BodyBuffer* appendBodyChunk(AsyncWebServerRequest* request, uint8_t* data, size_t len, size_t index, size_t total) {
  auto existing = g_bodyBuffers.find(request);
  if (existing != g_bodyBuffers.end() && existing->second && existing->second->failed) {
    if (index == 0) {
      // Same pointer reused by a new request: start fresh.
      delete existing->second;
      g_bodyBuffers.erase(existing);
    } else {
      return nullptr;
    }
  }
  const size_t limit = apiBodyLimitForUrl(request ? request->url() : String());
  if (total > limit || index + len > limit) {
    auto it = g_bodyBuffers.find(request);
    failBody(request, it != g_bodyBuffers.end() ? it->second : nullptr, 413, "{\"status\":\"payload_too_large\"}");
    return nullptr;
  }
  BodyBuffer* buf = getBodyBuffer(request, total);
  if (!buf) {
    request->send(507, "application/json", "{\"status\":\"insufficient_storage\"}");
    return nullptr;
  }
  BodyAppendResult res = appendBody(buf, data, len, index, total);
  if (res != BodyAppendResult::Ok) {
    if (res == BodyAppendResult::BadOffset) {
      failBody(request, buf, 400, "{\"status\":\"bad_body_offset\"}");
    } else if (res == BodyAppendResult::NoMemory) {
      failBody(request, buf, 507, "{\"status\":\"insufficient_storage\"}");
    } else {
      failBody(request, buf, 400, "{\"status\":\"bad_body\"}");
    }
    return nullptr;
  }
  return buf;
}

bool parseJsonBody(AsyncWebServerRequest* request, JsonDocument& doc, const char* tag) {
  auto it = g_bodyBuffers.find(request);
  if (it == g_bodyBuffers.end()) {
    setJsonBad(tag, "no_body_buffer", 0, "");
    return false;
  }
  BodyBuffer* buf = it->second;
  size_t len = buf->body.length();
  const char* body = buf->body.c_str();
  if (len >= 3 &&
      static_cast<uint8_t>(body[0]) == 0xEF &&
      static_cast<uint8_t>(body[1]) == 0xBB &&
      static_cast<uint8_t>(body[2]) == 0xBF) {
    Serial.printf("JSON parse error (%s): utf8_bom len=%u\n", tag, (unsigned)len);
    setJsonBad(tag, "utf8_bom", len, len > 80 ? buf->body.substring(0, 80) : buf->body);
    releaseBody(request);
    return false;
  }
  // Parse from String directly to preserve length and avoid early-NULL truncation edge-cases.
  DeserializationError err = deserializeJson(doc, buf->body);
  String head = len > 80 ? buf->body.substring(0, 80) : buf->body;
  releaseBody(request);
  if (err) {
    Serial.printf("JSON parse error (%s): %s (len=%u head=%s)\n",
                  tag, err.c_str(), (unsigned)len, head.c_str());
    setJsonBad(tag, err.c_str(), len, head);
    return false;
  }
  return true;
}

void sendJson(AsyncWebServerRequest* request, JsonDocument& doc, int code = 200) {
  if (doc.overflowed()) {
    request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"json_overflow\"}");
    return;
  }
  AsyncResponseStream* response = request->beginResponseStream("application/json");
  response->setCode(code);
  serializeJson(doc, *response);
  request->send(response);
}

template <typename TDoc>
String serializeJsonString(const TDoc& doc) {
  String payload;
  payload.reserve(measureJson(doc) + 1);
  serializeJson(doc, payload);
  return payload;
}

void sendSchemaError(AsyncWebServerRequest* request, const String& detail) {
  DynamicJsonDocument doc(256);
  doc["status"] = "invalid";
  doc["error"] = "schema_error";
  JsonArray details = doc.createNestedArray("details");
  if (detail.length() > 0) details.add(detail);
  sendJson(request, doc, 422);
}

void sendControlResult(AsyncWebServerRequest* request, const ControlResult& result, const String& action) {
  DynamicJsonDocument doc(256);
  doc["status"] = result.status ? result.status : "error";
  doc["ok"] = result.ok;
  doc["applied"] = result.applied;
  if (action.length() > 0) doc["action"] = action;
  if (result.error && result.error[0] != '\0') doc["error"] = result.error;
  sendJson(request, doc, result.httpCode);
}

String normalizeAction(const String& in) {
  String out = in;
  out.toLowerCase();
  return out;
}

const char* contentTypeForPath(const String& path) {
  if (path.endsWith(".html")) return "text/html";
  if (path.endsWith(".css")) return "text/css";
  if (path.endsWith(".js")) return "application/javascript";
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".svg")) return "image/svg+xml";
  return "text/plain";
}
} // namespace

WebServerManager::WebServerManager(ConfigManager* cfg_) : cfg(cfg_) {}

void WebServerManager::begin() {
  const uint16_t webPort =
    (cfg && cfg->deviceConfig.webPort >= 1 && cfg->deviceConfig.webPort <= 65535)
      ? (uint16_t)cfg->deviceConfig.webPort
      : 80u;
  server.~AsyncWebServer();
  new (&server) AsyncWebServer(webPort);
  fsMounted = LittleFS.begin();
  if (!fsMounted) {
    Serial.println("WebServer: LittleFS not mounted (begin() returned false)");
  } else {
    Serial.println("WebServer: LittleFS is mounted");
  }
  setupRoutes();
  server.begin();
  Serial.printf("Web server started on port %u\n", (unsigned)webPort);
}

bool WebServerManager::isAuthorized(AsyncWebServerRequest* request) const {
  if (!cfg) return true;

  // Critical endpoints stay token-protected whenever a token exists, even if
  // global API security is disabled for basic status/control compatibility.
  const String url = request ? request->url() : "";
  const bool criticalPath = isCriticalApiPath(url);
  if (!cfg->securityConfig.enabled && !criticalPath) return true;

  // Allow configuring security only when no token is set yet (initial setup).
  if (url == "/api/security" && cfg->securityConfig.apiToken.length() == 0) return true;

  if (cfg->securityConfig.apiToken.length() == 0) return !criticalPath && !cfg->securityConfig.enabled;

  String token;
  if (request->hasHeader("X-Api-Key")) {
    token = request->getHeader("X-Api-Key")->value();
  }
  if (token.length() == 0 && request->hasHeader("X-API-Token")) {
    token = request->getHeader("X-API-Token")->value();
  }
  bool ok = token.length() > 0 && token == cfg->securityConfig.apiToken;
  if (!ok) {
    IPAddress ip;
    if (request->client()) ip = request->client()->remoteIP();
    Serial.printf("AUTH FAIL %s from %s\n",
                  request->url().c_str(),
                  ip.toString().c_str());
  }
  return ok;
}

void WebServerManager::sendUnauthorized(AsyncWebServerRequest* request) const {
  request->send(401, "application/json", "{\"status\":\"unauthorized\"}");
}

// Request-complete handler shared by all JSON-body endpoints.  The body handler
// sends the real response; here we only answer the cases it never sees.
void WebServerManager::finishBodyRequest(AsyncWebServerRequest* request) const {
  if (!isAuthorized(request)) { sendUnauthorized(request); return; }
  if (request->contentLength() == 0) {
    // ESPAsyncWebServer never calls the body handler for an empty body, so
    // without this the client would hang until its own timeout.
    request->send(400, "application/json", "{\"status\":\"bad_json\",\"error\":\"empty_body\"}");
  }
}

void WebServerManager::otaHttpFinish(bool ok, const char* err) {
  otaHttpOk = ok;
  strncpy(otaHttpErr, err ? err : "", sizeof(otaHttpErr) - 1);
  otaHttpErr[sizeof(otaHttpErr) - 1] = '\0';
  const bool wasStarted = otaHttpUploadStarted;
  otaHttpUploadStarted = false;
  // On success keep "OTA active" (gate locked) until the scheduled restart.
  if (wasStarted && !ok && otaHttpStateCb) otaHttpStateCb(false);
}

// Upload chunk handler for firmware (U_FLASH) and filesystem (U_SPIFFS) OTA.
void WebServerManager::handleOtaChunk(int command, const char* tag, AsyncWebServerRequest* request,
                                      const String& filename, size_t index, uint8_t* data, size_t len, bool final) {
  if (index == 0) {
    if (otaHttpUploadStarted) {
      // Another upload owns Update; ignore this one (handleOtaDone -> 409).
      Serial.printf("[%s] reject: already_in_progress\n", tag);
      return;
    }
    otaHttpOwner = request;
    otaHttpOk = false;
    otaHttpErr[0] = '\0';
    if (!isAuthorized(request)) { strncpy(otaHttpErr, "unauthorized", sizeof(otaHttpErr) - 1); return; }
    if (!cfg || !cfg->otaConfig.enabled) { strncpy(otaHttpErr, "ota_disabled", sizeof(otaHttpErr) - 1); return; }
    if (gateBusyCb && gateBusyCb()) { strncpy(otaHttpErr, "gate_moving", sizeof(otaHttpErr) - 1); return; }
    if (request->contentLength() == 0) { strncpy(otaHttpErr, "empty_upload", sizeof(otaHttpErr) - 1); return; }
    Serial.printf("[%s] Start: %s size=%u\n", tag, filename.c_str(), (unsigned)request->contentLength());
    if (!otaHttpStateCb || !otaHttpStateCb(true)) {
      strncpy(otaHttpErr, "stop_not_confirmed", sizeof(otaHttpErr) - 1);
      return;
    }
    otaHttpUploadStarted = true;
    otaHttpLastChunkMs = millis();
    if (!Update.begin(UPDATE_SIZE_UNKNOWN, command)) {
      Serial.printf("[%s] begin error: %s\n", tag, Update.errorString());
      otaHttpFinish(false, Update.errorString());
      return;
    }
  }
  if (otaHttpOwner != request || !otaHttpUploadStarted) return;
  otaHttpLastChunkMs = millis();
  if (len > 0 && Update.isRunning()) {
    if (Update.write(data, len) != len) {
      Serial.printf("[%s] write error: %s - aborting\n", tag, Update.errorString());
      const String err = Update.errorString();
      Update.abort();
      otaHttpFinish(false, err.c_str());
      return;
    }
  }
  if (final) {
    if (Update.isRunning() && Update.end(true)) {
      Serial.printf("[%s] Done: %u B\n", tag, (unsigned)(index + len));
      otaHttpFinish(true, "");
    } else {
      Serial.printf("[%s] end error: %s\n", tag, Update.errorString());
      otaHttpFinish(false, Update.errorString());
    }
  }
}

// Request-complete handler for OTA uploads: exactly one response per request.
void WebServerManager::handleOtaDone(AsyncWebServerRequest* request, const char* target) {
  if (!isAuthorized(request)) { sendUnauthorized(request); return; }
  if (!cfg || !cfg->otaConfig.enabled) {
    request->send(423, "application/json",
                  String("{\"ok\":false,\"target\":\"") + target + "\",\"error\":\"ota_disabled\"}");
    return;
  }
  if (otaHttpOwner != request) {
    request->send(409, "application/json",
                  String("{\"ok\":false,\"target\":\"") + target + "\",\"error\":\"" +
                  (otaHttpUploadStarted ? "ota_busy" : "no_upload") + "\"}");
    return;
  }
  otaHttpOwner = nullptr;
  if (otaHttpOk) {
    request->send(200, "application/json", String("{\"ok\":true,\"target\":\"") + target + "\"}");
    // Restart from loop() after the response is flushed (no delay() in the
    // async_tcp task).
    scheduleRestart(1000);
    return;
  }
  if (otaHttpUploadStarted) {
    // Response handler ran without a final chunk (truncated upload).
    if (Update.isRunning()) Update.abort();
    otaHttpFinish(false, "incomplete_upload");
  }
  const int code = strcmp(otaHttpErr, "gate_moving") == 0 ||
                   strcmp(otaHttpErr, "stop_not_confirmed") == 0 ? 409 : 500;
  request->send(code, "application/json",
                String("{\"ok\":false,\"target\":\"") + target + "\",\"error\":\"" +
                (otaHttpErr[0] ? otaHttpErr : "update_failed") + "\"}");
}

void WebServerManager::setupRoutes() {
  server.on("/api/status", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    const uint32_t t0Us = micros();
    stats.apiReqCount++;
    stats.statusReqCount++;
    stats.lastApiReqMs = millis();
    stats.lastStatusReqMs = millis();
    // Heap document with headroom (the 4 KB stack document was close to full;
    // overflow turns /api/status into HTTP 500 and the UI looks frozen).
    DynamicJsonDocument doc(6144);
    if (doc.capacity() == 0) {
      request->send(503, "application/json", "{\"status\":\"error\",\"error\":\"low_memory\"}");
      return;
    }
    JsonObject root = doc.to<JsonObject>();
    ConfigLock cfgLock;
    if (statusCb) {
      statusCb(root);
    } else {
      stats.statusErrors++;
      root["ok"] = false;
      root["error"] = "no_status_provider";
    }
    const uint32_t dtUs = micros() - t0Us;
    stats.lastStatusDurationUs = dtUs;
    if (dtUs > stats.maxStatusDurationUs) stats.maxStatusDurationUs = dtUs;
    if (dtUs > 15000) {
      stats.statusSlowCount++;
      Serial.printf("[HTTP] /api/status slow dt=%luus heap=%u minHeap=%u ws=%u req=%lu\n",
                    (unsigned long)dtUs,
                    (unsigned)ESP.getFreeHeap(),
                    (unsigned)ESP.getMinFreeHeap(),
                    (unsigned)ws.count(),
                    (unsigned long)stats.statusReqCount);
    }
    sendJson(request, doc);
  });

  server.on("/api/status-lite", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    stats.apiReqCount++;
    stats.statusLiteReqCount++;
    stats.lastApiReqMs = millis();
    StaticJsonDocument<768> doc;
    JsonObject root = doc.to<JsonObject>();
    ConfigLock cfgLock;
    if (statusLiteCb) {
      statusLiteCb(root);
    } else if (statusCb) {
      statusCb(root);
    } else {
      stats.statusErrors++;
      root["ok"] = false;
      root["error"] = "no_status_provider";
    }
    sendJson(request, doc);
  });

  server.on("/api/config", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    if (request->url() != "/api/config") {
      request->send(404, "application/json", "{\"status\":\"not_found\"}");
      return;
    }
    String err;
    if (!cfg->ensureDefaultConfigExists(&err)) {
      request->send(500, "application/json", String("{\"status\":\"error\",\"error\":\"") + err + "\"}");
      return;
    }
    if (!LittleFS.exists(CONFIG_PATH)) {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"config_missing\"}");
      return;
    }
    request->send(200, "application/json", cfg->toApiJson(true, true));
  });


  // IMPORTANT: register /api/config/validate BEFORE /api/config.
  // ESPAsyncWebServer matches callback URIs by prefix (WebHandlerImpl.h:
  // request->url().startsWith(_uri + "/")), so a /api/config handler registered
  // first would swallow /api/config/validate and — for POST — SAVE the config
  // instead of doing a dry-run validation.
  server.on("/api/config/validate", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    if (request->url() != "/api/config/validate") {
      request->send(404, "application/json", "{\"status\":\"not_found\"}");
      return;
    }
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;
    ConfigLock cfgLock;  // serialise with config.load()/save() in other tasks

    String head = buf->body.length() > 80 ? buf->body.substring(0, 80) : buf->body;
#if defined(GATE_DEBUG_CONFIG)
    Serial.printf("[validate] total=%u head=%s\n", (unsigned)total, head.c_str());
#endif

    DynamicJsonDocument doc(CONFIG_JSON_CAPACITY);
    if (!parseJsonBody(request, doc, "api_config_validate")) {
      request->send(400, "application/json", "{\"status\":\"bad_json\"}");
      return;
    }
    JsonVariantConst root = doc.as<JsonVariantConst>();
    JsonVariantConst wrapped = doc["config"];
    if (wrapped.is<JsonObjectConst>()) {
      root = wrapped;
    }
    String err;
    if (!cfg->validate(root, err)) {
      sendSchemaError(request, err);
      return;
    }
    request->send(200, "application/json", "{\"status\":\"ok\"}");
  });

  server.on("/api/config", HTTP_PUT, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    if (request->url() != "/api/config") {
      request->send(404, "application/json", "{\"status\":\"not_found\"}");
      return;
    }
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;
    if (gateBusyCb && gateBusyCb()) {
      // Writing flash while the motor runs stalls both CPU cores and can
      // starve the hoverboard UART link.  Ask the client to retry later.
      releaseBody(request);
      request->send(409, "application/json", "{\"status\":\"busy\",\"error\":\"gate_moving\"}");
      return;
    }
    ConfigLock cfgLock;  // serialise with config.load()/save() in other tasks

    DynamicJsonDocument doc(CONFIG_JSON_CAPACITY);
    if (!parseJsonBody(request, doc, "api_config_put")) {
      request->send(400, "application/json", "{\"status\":\"bad_json\"}");
      return;
    }
    JsonVariantConst root = doc.as<JsonVariantConst>();
    JsonVariantConst wrapped = doc["config"];
    if (wrapped.is<JsonObjectConst>()) {
      root = wrapped;
    }

    const int previousWebPort = cfg ? cfg->deviceConfig.webPort : 80;
    ConfigManager updated = *cfg;
    updated.setSaveAllowedCallback(nullptr);
    String err;
    if (!updated.validate(root, err)) {
      sendSchemaError(request, err);
      return;
    }
    if (!updated.fromJsonVariant(root)) {
      request->send(400, "application/json", "{\"status\":\"bad_payload\"}");
      return;
    }
    if (!updated.save(nullptr)) {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"fs_write_failed\"}");
      return;
    }
    cfg->adoptPersistenceMetaFrom(updated);
    if (updated.deviceConfig.webPort != previousWebPort) {
      char response[128];
      snprintf(response, sizeof(response),
               "{\"status\":\"ok\",\"apply\":\"restart\",\"restartMs\":1500,\"redirectPort\":%d}",
               updated.deviceConfig.webPort);
      scheduleRestart(1500);
      request->send(200, "application/json", response);
      return;
    }
    scheduleRuntimeConfigApply();
    request->send(200, "application/json", "{\"status\":\"ok\",\"apply\":\"scheduled\"}");
  });

  server.on("/api/config", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    if (request->url() != "/api/config") {
      request->send(404, "application/json", "{\"status\":\"not_found\"}");
      return;
    }
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;
    if (gateBusyCb && gateBusyCb()) {
      // Writing flash while the motor runs stalls both CPU cores and can
      // starve the hoverboard UART link.  Ask the client to retry later.
      releaseBody(request);
      request->send(409, "application/json", "{\"status\":\"busy\",\"error\":\"gate_moving\"}");
      return;
    }
    ConfigLock cfgLock;  // serialise with config.load()/save() in other tasks

    DynamicJsonDocument doc(CONFIG_JSON_CAPACITY);
    if (!parseJsonBody(request, doc, "api_config")) {
      request->send(400, "application/json", "{\"status\":\"bad_json\"}");
      return;
    }
    JsonVariantConst root = doc.as<JsonVariantConst>();
    JsonVariantConst wrapped = doc["config"];
    if (wrapped.is<JsonObjectConst>()) {
      root = wrapped;
    }

    int requestedBrakingForce = -1;
    if (root.is<JsonObjectConst>()) {
      JsonObjectConst rootObj = root.as<JsonObjectConst>();
      JsonObjectConst motion = rootObj["motion"];
      if (!motion.isNull()) {
        JsonObjectConst advanced = motion["advanced"];
        if (!advanced.isNull()) {
          JsonObjectConst braking = advanced["braking"];
          if (!braking.isNull() && braking.containsKey("force")) {
            requestedBrakingForce = braking["force"] | -1;
          }
        }
      }
    }
    if (requestedBrakingForce >= 0) {
#if defined(GATE_DEBUG_CONFIG)
      Serial.printf("[config] motion.advanced.braking.force=%d\n", requestedBrakingForce);
#endif
    }

    const int previousWebPort = cfg ? cfg->deviceConfig.webPort : 80;
    ConfigManager updated = *cfg;
    // FIX: Clear saveAllowedCb on the copy so the web API save always
    // writes immediately.  The deferred-save mechanism is meant for
    // runtime position saves, not for user-initiated config changes.
    // Without this, if the gate happens to be moving the save is
    // silently deferred on this LOCAL copy (which is destroyed after
    // the request), causing the new config to be lost.
    updated.setSaveAllowedCallback(nullptr);
    String err;
    if (!updated.validate(root, err)) {
      sendSchemaError(request, err);
      return;
    }
    if (!updated.fromJsonVariant(root)) {
      request->send(400, "application/json", "{\"status\":\"bad_payload\"}");
      return;
    }
#if defined(GATE_DEBUG_CONFIG)
    Serial.printf("[CFG_SAVE] web POST: gate.maxDistance=%.3f\n", updated.gateConfig.maxDistance);
#endif
    if (!updated.save(nullptr)) {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"fs_write_failed\"}");
      return;
    }
#if defined(GATE_DEBUG_CONFIG)
    Serial.printf("[CFG_SAVE] web POST: save OK, scheduling apply\n");
#endif
    cfg->adoptPersistenceMetaFrom(updated);
    if (updated.deviceConfig.webPort != previousWebPort) {
      char response[128];
      snprintf(response,
               sizeof(response),
               "{\"status\":\"ok\",\"apply\":\"restart\",\"restartMs\":1500,\"redirectPort\":%d}",
               updated.deviceConfig.webPort);
      scheduleRestart(1500);
      request->send(200, "application/json", response);
      return;
    }
    scheduleRuntimeConfigApply();
    request->send(200, "application/json", "{\"status\":\"ok\",\"apply\":\"scheduled\"}");
  });

  // /api/config/validate is registered above, before /api/config handlers.
  // Do not move it below them: ESPAsyncWebServer prefix matching would let
  // POST /api/config save the config instead of validating it.

  server.on("/api/motion/profile", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    ConfigLock cfgLock;
    StaticJsonDocument<1536> doc;
    JsonObject motion = doc.createNestedObject("motion");
    motion["profile"] = cfg->motionConfig.profile;
    motion["expert"] = cfg->motionConfig.expert;
    motion["mode"] = cfg->motionConfig.mode;
    JsonObject simple = motion.createNestedObject("simple");
    simple["speedPctOpen"] = cfg->motionConfig.simple.speedPctOpen;
    simple["speedPctClose"] = cfg->motionConfig.simple.speedPctClose;
    simple["separateClose"] = cfg->motionConfig.simple.separateClose;
    simple["character"] = cfg->motionConfig.simple.character;
    JsonObject ui = motion.createNestedObject("ui");
    ui["speedOpen"] = cfg->motionConfig.ui.speedOpen;
    ui["speedClose"] = cfg->motionConfig.ui.speedClose;
    ui["accelSmoothness"] = cfg->motionConfig.ui.accelSmoothness;
    ui["decelSmoothness"] = cfg->motionConfig.ui.decelSmoothness;
    ui["slowdownDistance"] = cfg->motionConfig.ui.slowdownDistance;
    ui["brakingFeel"] = cfg->motionConfig.ui.brakingFeel;
    const MotionAdvancedConfig& advCfg = cfg->motionConfig.advanced;
    JsonObject advanced = motion.createNestedObject("advanced");
    advanced["maxSpeedOpen"] = advCfg.maxSpeedOpen;
    advanced["maxSpeedClose"] = advCfg.maxSpeedClose;
    advanced["minSpeed"] = advCfg.minSpeed;
    JsonObject rampOpen = advanced.createNestedObject("rampOpen");
    rampOpen["mode"] = advCfg.rampOpen.mode;
    rampOpen["value"] = advCfg.rampOpen.value;
    JsonObject rampClose = advanced.createNestedObject("rampClose");
    rampClose["mode"] = advCfg.rampClose.mode;
    rampClose["value"] = advCfg.rampClose.value;
    JsonObject braking = advanced.createNestedObject("braking");
    braking["startDistanceOpen"] = advCfg.braking.startDistanceOpen;
    braking["startDistanceClose"] = advCfg.braking.startDistanceClose;
    braking["force"] = advCfg.braking.force;
    braking["mode"] = advCfg.braking.mode;
    JsonObject effective = motion.createNestedObject("effective");
    cfg->buildMotionEffectiveJson(effective);
    sendJson(request, doc);
  });

  server.on("/api/motion/profile", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;
    if (gateBusyCb && gateBusyCb()) {
      // Writing flash while the motor runs stalls both CPU cores and can
      // starve the hoverboard UART link.  Ask the client to retry later.
      releaseBody(request);
      request->send(409, "application/json", "{\"status\":\"busy\",\"error\":\"gate_moving\"}");
      return;
    }
    ConfigLock cfgLock;  // serialise with config.load()/save() in other tasks

    DynamicJsonDocument payload(CONFIG_JSON_CAPACITY);
    if (!parseJsonBody(request, payload, "api_motion_profile")) {
      request->send(400, "application/json", "{\"status\":\"bad_json\"}");
      return;
    }

    DynamicJsonDocument wrapper(CONFIG_JSON_CAPACITY);
    wrapper["version"] = CONFIG_VERSION;
    JsonObject obj = wrapper.createNestedObject("motion");
    JsonVariantConst payloadRoot = payload.as<JsonVariantConst>();
    if (!payloadRoot.is<JsonObjectConst>()) {
      request->send(400, "application/json", "{\"status\":\"bad_payload\",\"error\":\"root_not_object\"}");
      return;
    }
    JsonObjectConst incoming = payloadRoot.as<JsonObjectConst>();
    // ArduinoJson v6: iterate const pairs and clone values into our mutable document via .set().
    for (JsonPairConst kv : incoming) {
      obj[kv.key().c_str()].set(kv.value());
    }

    String err;
    ConfigManager updated = *cfg;
    // Same as /api/config: a deferred save on this temporary copy would be
    // silently lost, so always write immediately (busy state checked above).
    updated.setSaveAllowedCallback(nullptr);
    if (!updated.validate(wrapper.as<JsonVariantConst>(), err)) {
      sendSchemaError(request, err);
      return;
    }
    if (!updated.fromJsonVariant(wrapper.as<JsonVariantConst>())) {
      request->send(400, "application/json", "{\"status\":\"bad_payload\"}");
      return;
    }
    if (!updated.save(nullptr)) {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"fs_write_failed\"}");
      return;
    }
    cfg->adoptPersistenceMetaFrom(updated);
    scheduleRuntimeConfigApply();
    request->send(200, "application/json", "{\"status\":\"ok\",\"apply\":\"scheduled\"}");
  });

  server.on("/api/motion/test", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<128> doc;
    if (!parseJsonBody(request, doc, "api_motion_test")) {
      request->send(400, "application/json", "{\"status\":\"bad_json\"}");
      return;
    }
    const char* action = doc["action"] | "";
    if (!action || action[0] == '\0') {
      request->send(400, "application/json", "{\"status\":\"missing_action\"}");
      return;
    }
    if (!controlCb) {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"control_unavailable\"}");
      return;
    }
    controlCb(String(action));
    request->send(200, "application/json", "{\"status\":\"ok\"}");
  });

  server.on("/api/mqtt/status", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    StaticJsonDocument<256> doc;
    bool enabled = mqtt ? mqtt->enabled() : false;
    doc["enabled"] = enabled;
    doc["connected"] = mqtt ? mqtt->connected() : false;
    doc["state"] = mqtt ? mqtt->state() : 0;
    doc["error"] = mqtt ? mqtt->lastError() : "mqtt_not_ready";
    sendJson(request, doc);
  });

  server.on("/api/mqtt/test", HTTP_POST, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    StaticJsonDocument<256> doc;
    if (!mqtt) {
      doc["ok"] = false;
      doc["connected"] = false;
      doc["state"] = 0;
      doc["error"] = "mqtt_not_ready";
      sendJson(request, doc);
      return;
    }
    String topic;
    String msg;
    bool ok = mqtt->testPublish(topic, msg);
    doc["ok"] = ok;
    doc["topic"] = topic;
    doc["msg"] = msg;
    doc["connected"] = mqtt->connected();
    doc["state"] = mqtt->state();
    doc["error"] = mqtt->lastError();
    sendJson(request, doc);
  });

  server.on("/api/led", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    StaticJsonDocument<256> doc;
    JsonObject root = doc.to<JsonObject>();
    if (led) {
      led->fillStatus(root);
    } else {
      root["enabled"] = false;
      root["error"] = "led_not_ready";
    }
    sendJson(request, doc);
  });

  server.on("/api/led", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    if (!led) {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"led_not_ready\"}");
      return;
    }
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<256> doc;
    if (!parseJsonBody(request, doc, "api_led_post")) {
      request->send(400, "application/json", "{\"status\":\"bad_json\"}");
      return;
    }

    if (doc.containsKey("enabled")) {
      led->setEnabled(doc["enabled"] | false);
    }
    if (doc.containsKey("brightness")) {
      int value = doc["brightness"] | led->getBrightness();
      if (value < 0 || value > 100) {
        request->send(422, "application/json", "{\"status\":\"invalid\",\"error\":\"brightness_out_of_range\"}");
        return;
      }
      led->setBrightness(value);
    }
    if (doc.containsKey("ringStartIndex") || doc.containsKey("ringReverse")) {
      int startIndex = doc["ringStartIndex"] | led->getRingStartIndex();
      bool reverse = doc["ringReverse"] | led->getRingReverse();
      if (startIndex < -4096 || startIndex > 4096) {
        request->send(422, "application/json", "{\"status\":\"invalid\",\"error\":\"ringStartIndex_out_of_range\"}");
        return;
      }
      led->setRingOrientation(startIndex, reverse);
    }
    if (doc.containsKey("mode")) {
      const char* mode = doc["mode"] | "";
      led->setMode(mode);
    }
    if (doc.containsKey("pattern")) {
      const char* pattern = doc["pattern"] | "flash";
      unsigned long duration = doc["overrideMs"] | doc["duration"] | 800;
      led->setOverride(pattern, duration);
    }
    if (doc["test"] | false) {
      led->startTest();
    }

    StaticJsonDocument<256> out;
    out["status"] = "ok";
    JsonObject ledObj = out.createNestedObject("led");
    led->fillStatus(ledObj);
    sendJson(request, out);
  });

  server.on("/api/led/test", HTTP_POST, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    if (led) {
      led->startTest();
      request->send(200, "application/json", "{\"status\":\"ok\"}");
    } else {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"led_not_ready\"}");
    }
  });

  server.on("/api/remotes", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    ConfigLock cfgLock;
    StaticJsonDocument<1536> doc;
    doc["antiRepeatMs"] = cfg->remoteConfig.antiRepeatMs;
    doc["antiReplay"] = cfg->remoteConfig.antiReplay;
    doc["replayWindow"] = cfg->remoteConfig.replayWindow;
    JsonArray legacy = doc.createNestedArray("remotes");
    JsonArray items = doc.createNestedArray("items");
    for (const auto& r : cfg->getRemotes()) {
      legacy.add(r.serial);
      JsonObject item = items.createNestedObject();
      item["serial"] = r.serial;
      item["name"] = r.name;
      item["enabled"] = r.enabled;
      item["lastCounter"] = r.lastCounter;
      item["lastSeenMs"] = r.lastSeenMs;
    }
    sendJson(request, doc);
  });

  server.on("/api/remotes", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<512> doc;
    if (!parseJsonBody(request, doc, "api_remotes_post")) { request->send(400, "application/json", "{\"status\":\"bad_json\"}"); return; }
    unsigned long serial = doc["serial"] | 0;
    if (serial == 0) { request->send(400, "application/json", "{\"status\":\"missing_serial\"}"); return; }

    String name = String((const char*)(doc["name"] | ""));
    bool enabled = doc["enabled"] | true;
    String action = String((const char*)(doc["action"] | ""));
    bool upsert = doc["upsert"] | false;

     RemoteEntry existing;
     bool exists = cfg->getRemote(serial, existing);

    if (action == "update") {
      if (!exists && !upsert) {
        request->send(404, "application/json", "{\"status\":\"not_found\"}");
        return;
      }
      if (!exists && upsert) {
        if (!cfg->addRemote(serial, name)) {
          request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"fs_write_failed\",\"detail\":\"add_remote_failed\"}");
          return;
        }
      }
      if (cfg->updateRemote(serial, name, enabled)) {
        request->send(200, "application/json", "{\"status\":\"ok\"}");
      } else {
        String detail = cfg->getLastRemotesSaveError();
        if (detail.length() == 0) detail = "save_failed";
        request->send(500, "application/json",
                      String("{\"status\":\"error\",\"error\":\"fs_write_failed\",\"detail\":\"") + detail + "\"}");
      }
      return;
    }

    if (action.length() > 0 && action != "add") {
      request->send(400, "application/json", "{\"status\":\"bad_payload\",\"error\":\"bad_action\"}");
      return;
    }

    if (exists) {
      request->send(409, "application/json", "{\"status\":\"exists\"}");
      return;
    }

    if (cfg->addRemote(serial, name)) {
      request->send(200, "application/json", "{\"status\":\"ok\"}");
    } else {
      String detail = cfg->getLastRemotesSaveError();
      if (detail.length() == 0) detail = "save_failed";
      request->send(500, "application/json",
                    String("{\"status\":\"error\",\"error\":\"fs_write_failed\",\"detail\":\"") + detail + "\"}");
    }
  });

  server.on("/api/remotes", HTTP_DELETE, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<256> doc;
    if (!parseJsonBody(request, doc, "api_remotes_delete")) { request->send(400, "application/json", "{\"status\":\"bad_json\"}"); return; }
    unsigned long serial = doc["serial"] | 0;
    if (serial == 0) { request->send(400, "application/json", "{\"status\":\"missing_serial\"}"); return; }
    RemoteEntry existing;
    bool exists = cfg->getRemote(serial, existing);
    if (!exists) {
      request->send(404, "application/json", "{\"status\":\"not_found\"}");
      return;
    }
    if (cfg->removeRemote(serial)) {
      request->send(200, "application/json", "{\"status\":\"ok\"}");
    } else {
      String detail = cfg->getLastRemotesSaveError();
      if (detail.length() == 0) detail = "save_failed";
      request->send(500, "application/json",
                    String("{\"status\":\"error\",\"error\":\"fs_write_failed\",\"detail\":\"") + detail + "\"}");
    }
  });

  server.on("/api/learn", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    StaticJsonDocument<128> doc;
    doc["enabled"] = learnMode;
    sendJson(request, doc);
  });

  server.on("/api/learn", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<128> doc;
    if (!parseJsonBody(request, doc, "api_learn_post")) { request->send(400, "application/json", "{\"status\":\"bad_json\"}"); return; }
    bool enable = doc["enable"] | false;
    learnMode = enable;
    if (learnCb) learnCb(enable);
    request->send(200, "application/json", "{\"status\":\"ok\"}");
  });

  server.on("/api/test_remote", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    StaticJsonDocument<256> doc;
    JsonObject root = doc.to<JsonObject>();
    if (remoteStateCb) {
      ConfigLock cfgLock;
      remoteStateCb(root);
    }
    sendJson(request, doc);
  });

  server.on("/api/test_remote", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<256> doc;
    if (!parseJsonBody(request, doc, "api_test_remote_post")) { request->send(400, "application/json", "{\"status\":\"bad_json\"}"); return; }
    unsigned long serial = doc["serial"] | 0;
    unsigned long encript = doc["encript"] | 0;
    bool btnT = doc["btnToggle"] | false;
    bool btnG = doc["btnGreen"] | false;
    StaticJsonDocument<256> ev;
    ev["type"] = "test_remote";
    ev["serial"] = serial;
    ev["encript"] = encript;
    ev["btnToggle"] = btnT;
    ev["btnGreen"] = btnG;
    String payload = serializeJsonString(ev);
    ws.textAll(payload);

    if (testCb) testCb(serial, encript, btnT, btnG, false);
    request->send(200, "application/json", "{\"status\":\"ok\"}");
  });

  server.on("/api/fs_status", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    StaticJsonDocument<512> doc;
    bool exists = LittleFS.exists(CONFIG_PATH);
    size_t size = 0;
    if (exists) {
      File f = LittleFS.open(CONFIG_PATH, "r");
      if (f) {
        size = f.size();
        f.close();
      }
    }
    // LittleFS.usedBytes() walks the whole filesystem (~1.5 s per call on this
    // device) and blocked the async web task for ~3 s.  Use cached values
    // refreshed by the ConfigSave background task.
    uint32_t fsTotal = 0, fsUsed = 0;
    getFsStatsCached(&fsTotal, &fsUsed);
    doc["mounted"] = fsMounted;
    doc["totalBytes"] = fsTotal;
    doc["usedBytes"] = fsUsed;
    doc["freeBytes"] = fsTotal >= fsUsed ? (fsTotal - fsUsed) : 0;
    doc["statsCached"] = true;
    doc["exists_config"] = exists;
    doc["config_size"] = (unsigned)size;
    ConfigLock cfgLock;
    doc["last_save_ms"] = cfg ? cfg->getLastSaveMs() : 0;
    doc["last_save_error"] = cfg ? cfg->getLastSaveError() : "";
    sendJson(request, doc);
  });

  server.on("/api/diagnostics", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    stats.apiReqCount++;
    stats.lastApiReqMs = millis();
    // Include the per-phase loop timing snapshot without growing /api/status.
    DynamicJsonDocument doc(7168);
    if (doc.capacity() == 0) {
      request->send(503, "application/json", "{\"status\":\"error\",\"error\":\"low_memory\"}");
      return;
    }
    JsonObject root = doc.to<JsonObject>();
    root["uptimeMs"] = millis();
    JsonObject jsonObj = root.createNestedObject("json");
    jsonObj["lastBadMs"] = g_jsonParseDiag.lastBadMs;
    jsonObj["lastBadLen"] = (unsigned)g_jsonParseDiag.lastBadLen;
    jsonObj["lastBadTag"] = g_jsonParseDiag.lastBadTag;
    jsonObj["lastBadErr"] = g_jsonParseDiag.lastBadErr;
    jsonObj["lastBadHead"] = g_jsonParseDiag.lastBadHead;
    JsonObject ledObj = root.createNestedObject("led");
    if (led) {
      led->fillStatus(ledObj);
    } else {
      ledObj["enabled"] = false;
      ledObj["error"] = "led_not_ready";
    }
    if (diagnosticsCb) {
      ConfigLock cfgLock;
      diagnosticsCb(root);
    }
    sendJson(request, doc);
  });

  server.on("/api/fslist", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    StaticJsonDocument<512> doc;
    JsonArray arr = doc.createNestedArray("files");
    File root = LittleFS.open("/");
    if (!root) {
      doc["error"] = "fs_open_failed";
      String out;
      serializeJson(doc, out);
      request->send(500, "application/json", out);
      return;
    }
    File file = root.openNextFile();
    while (file) {
      arr.add(String(file.name()));
      file.close();
      file = root.openNextFile();
    }
    root.close();
    String out;
    serializeJson(doc, out);
    request->send(200, "application/json", out);
  });

  server.on("/api/wifi", HTTP_POST, [](AsyncWebServerRequest *request){
    request->send(200, "text/plain", "OK");
  });

  server.on("/api/reboot", HTTP_POST, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    request->send(200, "application/json", "{\"status\":\"ok\"}");
    scheduleRestart(100);
  });

  // HTTP OTA upload — prześlij skompilowany .bin przez przeglądarkę.
  // Autoryzacja jak pozostałe endpointy API.
  // HTTP OTA upload of firmware .bin (multipart field "firmware"/any name).
  // The previous firmware stays in the other OTA slot; see ota_guard for the
  // automatic rollback on a bad image.
  server.on("/api/ota/upload", HTTP_POST,
    [this](AsyncWebServerRequest *request) { handleOtaDone(request, "firmware"); },
    [this](AsyncWebServerRequest *request, const String &filename,
           size_t index, uint8_t *data, size_t len, bool final) {
      handleOtaChunk(U_FLASH, "OTA-HTTP", request, filename, index, data, len, final);
    }
  );


  auto factoryResetHandler = [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    if (led) led->setFactoryCountdown(3);
    request->send(200, "application/json", "{\"status\":\"ok\"}");
    scheduleFactoryReset(3200);
  };
  // HTTP LittleFS OTA upload - upload esp32/.pio/build/esp32/littlefs.bin.
  // This updates the filesystem/data partition, not the firmware partition.
  server.on("/api/ota/fs", HTTP_POST,
    [this](AsyncWebServerRequest *request) { handleOtaDone(request, "fs"); },
    [this](AsyncWebServerRequest *request, const String &filename,
           size_t index, uint8_t *data, size_t len, bool final) {
      handleOtaChunk(U_SPIFFS, "OTA-FS", request, filename, index, data, len, final);
    }
  );
  server.on("/api/factory_reset", HTTP_POST, factoryResetHandler);
  server.on("/api/factory-reset", HTTP_POST, factoryResetHandler);

  server.on("/api/gate/calibrate", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<128> doc;
    if (!parseJsonBody(request, doc, "api_gate_calibrate")) {
      request->send(400, "application/json", "{\"status\":\"bad_json\"}");
      return;
    }
    const char* mode = doc["set"] | "";
    if (!mode || mode[0] == '\0') {
      request->send(400, "application/json", "{\"status\":\"missing_set\"}");
      return;
    }
    if (!gateCalibrateCb) {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"calibrate_not_ready\"}");
      return;
    }
    if (!gateCalibrateCb(mode)) {
      request->send(422, "application/json", "{\"status\":\"invalid\",\"error\":\"calibrate_invalid\"}");
      return;
    }
    request->send(200, "application/json", "{\"status\":\"ok\"}");
  });

  // Convenience endpoint for bench testing (no limit switches yet):
  // sets current position as ZERO using the same logic as /api/gate/calibrate {set:"zero"}.
  server.on("/api/zero", HTTP_POST, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    if (!gateCalibrateCb) {
      request->send(500, "application/json", "{\"status\":\"error\",\"error\":\"calibrate_not_ready\"}");
      return;
    }
    if (!gateCalibrateCb("zero")) {
      request->send(422, "application/json", "{\"status\":\"invalid\",\"error\":\"calibrate_failed\"}");
      return;
    }
    request->send(200, "application/json", "{\"status\":\"ok\"}");
  });

  server.on("/api/control", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    if (otaActiveCb && otaActiveCb()) {
      request->send(423, "application/json", "{\"status\":\"blocked\",\"error\":\"ota_active\"}");
      return;
    }
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<128> doc;
    if (!parseJsonBody(request, doc, "api_control_post")) { request->send(400, "application/json", "{\"status\":\"bad_json\"}"); return; }
    String action = normalizeAction(String((const char*)(doc["action"] | doc["cmd"] | "")));
    if (action.length() == 0) {
      if (doc.containsKey("position")) {
        float pos = doc["position"] | NAN;
        if (isfinite(pos)) {
          action = String("goto:") + String(pos, 3);
        }
      } else if (doc.containsKey("target")) {
        float pos = doc["target"] | NAN;
        if (isfinite(pos)) {
          action = String("goto:") + String(pos, 3);
        }
      } else if (doc.containsKey("positionMm")) {
        long posMm = doc["positionMm"] | LONG_MIN;
        if (posMm != LONG_MIN) {
          action = String("goto_mm:") + String(posMm);
        }
      } else if (doc.containsKey("targetMm")) {
        long posMm = doc["targetMm"] | LONG_MIN;
        if (posMm != LONG_MIN) {
          action = String("goto_mm:") + String(posMm);
        }
      }
    }
    if (!controlCb || action.length() == 0) {
      request->send(422, "application/json", "{\"status\":\"invalid\",\"error\":\"missing_action_or_position\"}");
      return;
    }
    sendControlResult(request, controlCb(action), action);
  });

  server.on("/api/move", HTTP_POST, [this](AsyncWebServerRequest *request){
    finishBodyRequest(request);
  }, NULL, [this](AsyncWebServerRequest* request, uint8_t *data, size_t len, size_t index, size_t total){
    if (!isAuthorized(request)) return;  // 401 is sent once, by finishBodyRequest()
    if (otaActiveCb && otaActiveCb()) {
      request->send(423, "application/json", "{\"status\":\"blocked\",\"error\":\"ota_active\"}");
      return;
    }
    BodyBuffer* buf = appendBodyChunk(request, data, len, index, total);
    if (!buf) return;
    if (index + len != total) return;

    StaticJsonDocument<160> doc;
    if (!parseJsonBody(request, doc, "api_move_post")) {
      request->send(400, "application/json", "{\"status\":\"bad_json\"}");
      return;
    }

    String action;
    if (doc.containsKey("position")) {
      float pos = doc["position"] | NAN;
      if (isfinite(pos)) action = String("goto:") + String(pos, 3);
    } else if (doc.containsKey("target")) {
      float pos = doc["target"] | NAN;
      if (isfinite(pos)) action = String("goto:") + String(pos, 3);
    } else if (doc.containsKey("positionMm")) {
      long posMm = doc["positionMm"] | LONG_MIN;
      if (posMm != LONG_MIN) action = String("goto_mm:") + String(posMm);
    } else if (doc.containsKey("targetMm")) {
      long posMm = doc["targetMm"] | LONG_MIN;
      if (posMm != LONG_MIN) action = String("goto_mm:") + String(posMm);
    }

    if (!controlCb || action.length() == 0) {
      request->send(422, "application/json", "{\"status\":\"invalid\",\"error\":\"missing_position\"}");
      return;
    }

    sendControlResult(request, controlCb(action), action);
  });

  server.on("/control", HTTP_GET, [this](AsyncWebServerRequest *request){
    if (!isAuthorized(request)) { sendUnauthorized(request); return; }
    if (request->hasParam("command")) {
      String action = normalizeAction(request->getParam("command")->value());
      if (controlCb && action.length() > 0) {
        sendControlResult(request, controlCb(action), action);
        return;
      }
    }
    request->send(422, "application/json", "{\"status\":\"invalid\",\"error\":\"missing_action\"}");
  });

  server.on("/favicon.ico", HTTP_GET, [](AsyncWebServerRequest *request){
    if (LittleFS.exists("/favicon.ico")) {
      request->send(LittleFS, "/favicon.ico", "image/x-icon");
      return;
    }
    if (LittleFS.exists("/favicon.ico.gz")) {
      AsyncWebServerResponse* response = request->beginResponse(LittleFS, "/favicon.ico.gz", "image/x-icon");
      response->addHeader("Content-Encoding", "gzip");
      request->send(response);
      return;
    }
    request->send(404, "text/plain", "Not found");
  });

  server.onNotFound([](AsyncWebServerRequest *request){
    String url = request->url();
    if (request->method() != HTTP_GET || !isPublicUiPath(url)) {
      request->send(404, "text/plain", "Not found");
      return;
    }
    if (url.endsWith("/")) {
      url += "index.html";
    }
    if (LittleFS.exists(url)) {
      request->send(LittleFS, url, contentTypeForPath(url));
      return;
    }
    String gz = url + ".gz";
    if (LittleFS.exists(gz)) {
      AsyncWebServerResponse* response = request->beginResponse(LittleFS, gz, contentTypeForPath(url));
      response->addHeader("Content-Encoding", "gzip");
      request->send(response);
      return;
    }
    request->send(404, "text/plain", "Not found");
  });

  ws.onEvent([this](AsyncWebSocket * server, AsyncWebSocketClient * client, AwsEventType type, void * arg, uint8_t *data, size_t len){
    (void)server;
    (void)arg;
    (void)data;
    (void)len;
    if (type == WS_EVT_CONNECT) {
      stats.lastWsConnectMs = millis();
      if (!statusCb) return;
      // Status JSON is ~3.3 KB: the old 2 KB document silently dropped fields.
      DynamicJsonDocument doc(6144);
      if (doc.capacity() == 0) return;
      doc["type"] = "status";
      JsonObject dataObj = doc.createNestedObject("data");
      {
        ConfigLock cfgLock;
        statusCb(dataObj);
      }
      if (doc.overflowed()) {
        Serial.println("[WS] status overflow on connect - skipped");
        return;
      }
      String payload = serializeJsonString(doc);
      client->text(payload);
      return;
    }
    if (type == WS_EVT_DISCONNECT) {
      stats.lastWsDisconnectMs = millis();
    }
  });

  // Keep clients on the HTTP polling fallback. The current WebSocket library
  // can abort the firmware when allocating a broadcast buffer under load.

  server.serveStatic("/", LittleFS, "/")
    .setDefaultFile("index.html")
    .setCacheControl("max-age=300, public")
    .setFilter([](AsyncWebServerRequest* request) { return isPublicUiPath(request->url()); });
}

void WebServerManager::setLearnCallback(LearnCb cb) {
  learnCb = cb;
}

void WebServerManager::setTestCallback(TestCb cb) {
  testCb = cb;
}

void WebServerManager::setControlCallback(ControlCb cb) {
  controlCb = cb;
}

void WebServerManager::setGateCalibrateCallback(GateCalibrateCb cb) {
  gateCalibrateCb = cb;
}

void WebServerManager::setStatusCallback(StatusCb cb) {
  statusCb = cb;
}

void WebServerManager::setStatusLiteCallback(StatusLiteCb cb) {
  statusLiteCb = cb;
}

void WebServerManager::setDiagnosticsCallback(DiagnosticsCb cb) {
  diagnosticsCb = cb;
}

void WebServerManager::setRemoteStateCallback(RemoteStateCb cb) {
  remoteStateCb = cb;
}

void WebServerManager::setMqttManager(MqttManager* mqtt_) {
  mqtt = mqtt_;
}

void WebServerManager::setLedController(LedController* led_) {
  led = led_;
}

void WebServerManager::setMotorController(MotorController* motor_) {
  motor = motor_;
}

void WebServerManager::setLearnState(bool enabled) {
  learnMode = enabled;
}

void WebServerManager::broadcastJson(const String &json) {
  ws.textAll(json);
}

void WebServerManager::broadcastJson(const char* json) {
  if (!json) return;
  ws.textAll(json);
}

void WebServerManager::broadcastStatus() {
  if (!statusCb) return;
  if (ws.count() == 0) return;
  // Status JSON is ~3.3 KB: the old 2 KB document silently dropped fields.
  DynamicJsonDocument doc(6144);
  if (doc.capacity() == 0) return;
  doc["type"] = "status";
  JsonObject data = doc.createNestedObject("data");
  {
    ConfigLock cfgLock;
    statusCb(data);
  }
  if (doc.overflowed()) {
    static uint32_t lastLogMs = 0;
    if (millis() - lastLogMs > 10000) {
      lastLogMs = millis();
      Serial.println("[WS] status overflow - broadcast skipped");
    }
    return;
  }
  if (data.containsKey("uptimeMs")) {
    unsigned long uptime = data["uptimeMs"] | 0UL;
    data["uptimeMs"] = (uptime / 1000UL) * 1000UL;
  }
  String payload = serializeJsonString(doc);
  ws.textAll(payload);
}

void WebServerManager::broadcastEvent(const char* level, const char* message) {
  if (ws.count() == 0) return;
  StaticJsonDocument<256> doc;
  doc["type"] = "event";
  doc["level"] = level;
  doc["message"] = message;
  String payload = serializeJsonString(doc);
  ws.textAll(payload);
}

void WebServerManager::maintenance() {
  stats.lastMaintenanceMs = millis();
  ws.cleanupClients();
  // Body buffers are cleaned in the async_tcp task (purgeStaleBodyBuffers);
  // touching g_bodyBuffers here raced with the web task.

  // HTTP OTA watchdog: if the client vanished mid-upload, release Update and
  // the "OTA active" gate lock instead of blocking the gate forever.
  if (otaHttpUploadStarted && (millis() - otaHttpLastChunkMs) > 20000) {
    Serial.println("[OTA-HTTP] upload stalled >20 s - aborting");
    if (Update.isRunning()) Update.abort();
    otaHttpFinish(false, "upload_stalled");
    otaHttpOwner = nullptr;
  }
}

WebRuntimeStats WebServerManager::runtimeStats() const {
  WebRuntimeStats out = stats;
  out.wsClients = (uint16_t)ws.count();
  return out;
}
