/* global __keecoTodoReminders, __keecoDevice, __keecoFiles, __keecoSocket, __keecoPeer, __keecoLifecycleSettled, __keecoSessionChanged, __keecoAsyncFail, __keecoActiveKeyId, __keecoHttpCancel, __keecoHttpOpen, __keecoHttpRead, __keecoNow, __keecoOpen, __keecoOpenAad, __keecoRandomBytes, __keecoSeal, __keecoSealAad, __keecoSealedByActiveKey, __keecoSettle, __keecoSha256Hex, __keecoSqlite, __keecoTakeAsyncEvents, __keecoTakePending, __keecoTimerClear, __keecoTimerStart, __keecoToken, keecoTrusted */
/*
 * KeeCo fixed native adapter — dispatch layer (phase 4).
 *
 * This file is a PACKAGED, IMMUTABLE input evaluated exactly once, after the
 * closed trusted bundle, on the native QuickJS realm. It is hand-audited
 * native source (apps/mobile/android/.../assets/keeco/trusted-dispatch.js),
 * never regenerated from anything the UI provides.
 *
 * Hard rules it implements:
 *  - No payload VALUE is ever interpolated into evaluated source. Native
 *    hands payloads over as JSON strings through __keecoTakePending(); this
 *    script reads them and dispatches to fixed engine methods only.
 *  - SQLite blobs cross as one Base64 string, independent of the structural
 *    JSON node budget, and are restored to Uint8Array on read.
 *  - getRandomValues FILLS the supplied array with native SecureRandom bytes
 *    and returns that same array (the WebCrypto contract).
 */
(function () {
  'use strict';

  function toWire(value) {
    return value instanceof Uint8Array ? { __blob__: value.toBase64() } : value;
  }

  function fromWire(value) {
    if (value !== null && typeof value === 'object' && typeof value.__blob__ === 'string') {
      return Uint8Array.fromBase64(value.__blob__, { lastChunkHandling: 'strict' });
    }
    return value;
  }

  function unwrapSqlite(raw) {
    var outcome = JSON.parse(raw);
    if (outcome && outcome.__error__) {
      throw new Error(outcome.__error__);
    }
    return outcome;
  }

  var sqlitePath = unwrapSqlite(__keecoSqlite('path', null, null)).value;

  var sqliteBinding = {
    path: sqlitePath,
    exclusive: true,
    execute: function (sql, params) {
      var wired = [];
      for (var i = 0; i < params.length; i++) wired.push(toWire(params[i]));
      var outcome = unwrapSqlite(__keecoSqlite('execute', sql, JSON.stringify(wired)));
      var rows = [];
      for (var r = 0; r < outcome.rows.length; r++) {
        var source = outcome.rows[r];
        var row = {};
        for (var key in source) {
          if (Object.prototype.hasOwnProperty.call(source, key)) {
            row[key] = fromWire(source[key]);
          }
        }
        rows.push(row);
      }
      return { read: outcome.read, rows: rows, changes: outcome.changes };
    },
    executeScript: function (sql) {
      unwrapSqlite(__keecoSqlite('script', sql, null));
    },
    close: function () {
      unwrapSqlite(__keecoSqlite('close', null, null));
    }
  };

  var cryptoFacility = {
    getRandomValues: function (bytes) {
      var secure = JSON.parse(__keecoRandomBytes(bytes.length));
      for (var i = 0; i < bytes.length; i++) bytes[i] = secure[i] & 0xff;
      return bytes;
    },
    sha256Hex: function (text) {
      return __keecoSha256Hex(String(text));
    },
    randomUrlSafeToken: function () {
      return __keecoToken();
    }
  };

  var clockFacility = {
    now: function () {
      return __keecoNow();
    }
  };

  /*
   * Secrets facility (provider api keys): seal returns an opaque keystore
   * ref; open returns the plaintext or null ONLY when the ref names nothing
   * stored. Typed native failures (corrupt envelope / tag mismatch / key
   * invalidated / unavailable) cross as Error objects and are NEVER mapped
   * to null — a broken stored credential must not read as an absence.
   *
   * The AAD-authenticated face (phase 5d enterprise) additionally binds a
   * ciphertext to its row: the aad string's UTF-8 bytes are GCM
   * authenticated, so a blob copied between rows refuses to open. v2
   * envelopes carry their keyring slot (active key id for provenance —
   * reported only once the slot proves usable). sealedByActiveKey
   * AUTHENTICATES the tag under the active key before answering true; a
   * wrong-row aad or tampered blob answers false so the owner re-seals.
   */
  var secretsFacility = {
    seal: function (plaintext) {
      var outcome = JSON.parse(__keecoSeal(String(plaintext)));
      if (outcome && outcome.__error__) {
        throw new Error('keeco_secret_seal_failed: ' + outcome.__error__);
      }
      return outcome.value;
    },
    open: function (ref) {
      var outcome = JSON.parse(__keecoOpen(String(ref)));
      if (outcome && outcome.__error__) {
        throw new Error('keeco_secret_open_failed: ' + outcome.__error__);
      }
      return outcome.value === null ? null : outcome.value;
    },
    sealAad: function (plaintext, aad) {
      var outcome = JSON.parse(__keecoSealAad(String(plaintext), String(aad)));
      if (outcome && outcome.__error__) {
        throw new Error('keeco_secret_seal_failed: ' + outcome.__error__);
      }
      return outcome.value;
    },
    openAad: function (ref, aad) {
      var outcome = JSON.parse(__keecoOpenAad(String(ref), String(aad)));
      if (outcome && outcome.__error__) {
        throw new Error('keeco_secret_open_failed: ' + outcome.__error__);
      }
      return outcome.value;
    },
    activeKeyId: function () {
      var outcome = JSON.parse(__keecoActiveKeyId());
      if (outcome && outcome.__error__) {
        throw new Error('keeco_secret_keyring_failed: ' + outcome.__error__);
      }
      return outcome.value;
    },
    sealedByActiveKey: function (ref, aad) {
      var outcome = JSON.parse(__keecoSealedByActiveKey(String(ref), String(aad)));
      if (outcome && outcome.__error__) {
        throw new Error('keeco_secret_keyring_failed: ' + outcome.__error__);
      }
      return outcome.value === true;
    }
  };

  /*
   * Bounded native HTTP facility (phase 5d). open() starts a job on the
   * native HTTPS transport (https-only, redirects never followed, platform
   * TLS); progress arrives as async events, never return values. read() asks
   * for the NEXT chunk (exactly one chunk/end/error event answers it);
   * cancel() aborts the job — disconnecting the socket, which is also how a
   * Run stop aborts in-flight model HTTP.
   */
  var httpFacility = {
    open: function (request) {
      var outcome = JSON.parse(__keecoHttpOpen(JSON.stringify(request)));
      if (outcome && outcome.__error__) {
        throw new Error('keeco_http_failed: ' + outcome.__error__);
      }
      return { jobId: outcome.jobId };
    },
    read: function (jobId) {
      __keecoHttpRead(jobId);
    },
    cancel: function (jobId) {
      __keecoHttpCancel(jobId);
    }
  };

  /* Native-scheduled timers; fires arrive as async events, never inline. */
  var timersFacility = {
    start: function (kind, delayMs) {
      var outcome = JSON.parse(__keecoTimerStart(kind, delayMs));
      if (outcome && outcome.__error__) {
        throw new Error('keeco_timer_failed: ' + outcome.__error__);
      }
      return outcome.id;
    },
    clear: function (id) {
      __keecoTimerClear(id);
    }
  };

  /*
   * The async event pump: the bundle registers ONE sink at initialize;
   * native coalesces events and evaluates the FIXED `__keecoPumpAsync()`
   * expression (constants only — payloads never touch source), which drains
   * the queue through __keecoTakeAsyncEvents() and forwards the batch.
   *
   * Delivery is deliberately NOT contained here: the batch was already
   * DEQUEUED natively, so a failed delivery cannot be retried — swallowing
   * it would report a clean pump after SILENT LOSS. A sink-level failure
   * propagates to the native pump loop, which aborts the async lane,
   * quarantines the realm and signals the host (outcome unknown). Ordinary
   * timer-user callback exceptions are a different thing and are contained
   * INSIDE the realm-standard sink (each callback has its own guard).
   */
  var asyncSink = null;
  var asyncFacility = {
    fail: function (reason) {
      if (reason !== 'unhandled_rejection') throw new Error('invalid async failure reason');
      __keecoAsyncFail(reason);
    },
    setSink: function (fn) {
      if (typeof fn !== 'function') {
        throw new Error('the async sink must be a function');
      }
      asyncSink = fn;
    }
  };

  var deviceSinks = [];
  var deviceExecutionFacility = {
    describe: function () {
      return __keecoDeviceExecution('describe');
    },
    control: function (op) {
      return __keecoDeviceExecution(op);
    },
    submit: function (raw) {
      return __keecoDeviceExecution('submit', raw);
    },
    cancel: function (handle) {
      __keecoDeviceExecution('cancel', handle);
    },
    readFrame: function (handle, offset) {
      return __keecoDeviceExecution('frame-read', handle, offset);
    },
    releaseFrame: function (handle) {
      __keecoDeviceExecution('frame-release', handle);
    },
    subscribe: function (sink) {
      if (deviceSinks.length >= 8) throw new Error('device_subscription_limit');
      deviceSinks.push(sink);
      return function () {
        var i = deviceSinks.indexOf(sink);
        if (i >= 0) deviceSinks.splice(i, 1);
      };
    }
  };
  globalThis.__keecoPumpAsync = function () {
    var deviceEvents = JSON.parse(__keecoDeviceExecution('drain'));
    deviceEvents.forEach(function (event) {
      deviceSinks.slice().forEach(function (sink) {
        try {
          sink(event);
        } catch (_) {
          /* confined to the device lane */
        }
      });
    });
    var raw = __keecoTakeAsyncEvents();
    if (raw === null || raw === '' || asyncSink === null) return null;
    asyncSink(JSON.parse(raw));
    return null;
  };

  globalThis.__keecoEngine = null;

  globalThis.__keecoAbiVersion = function () {
    return typeof keecoTrusted === 'object' && keecoTrusted !== null
      ? String(keecoTrusted.abiVersion)
      : null;
  };

  globalThis.__keecoUtf8 = function (text) {
    return JSON.stringify(keecoTrusted.utf8.encode(text));
  };

  globalThis.__keecoInstall = function () {
    globalThis.__keecoEngine = keecoTrusted.install({
      settle: function (callId, envelope) {
        __keecoSettle(String(callId), JSON.stringify(envelope));
      }
    });
  };

  globalThis.__keecoCall = function (method) {
    var engine = globalThis.__keecoEngine;
    var raw = __keecoTakePending();
    var pending = raw === null || raw === undefined || raw === '' ? null : JSON.parse(raw);
    switch (method) {
      case 'initialize':
        return engine
          .initialize({
            facilities: {
              platform: 'android',
              sessionChanged: function (preview) {
                __keecoSessionChanged(preview);
              },
              reminders: {
                call: function (operation, payload) {
                  return __keecoTodoReminders(operation, payload);
                }
              },
              deviceExecution: __keecoDeviceExecution('present')
                ? deviceExecutionFacility
                : undefined,
              device: {
                call: function (operation, payload) {
                  return __keecoDevice(operation, payload);
                }
              },
              files: {
                call: function (operation, payload) {
                  return __keecoFiles(operation, payload);
                }
              },
              socket: {
                call: function (operation, payload) {
                  return __keecoSocket(operation, payload);
                }
              },
              peer: {
                call: function (operation, payload) {
                  return __keecoPeer(operation, payload);
                }
              },
              crypto: cryptoFacility,
              sqlite: sqliteBinding,
              clock: clockFacility,
              secrets: secretsFacility,
              http: httpFacility,
              timers: timersFacility,
              async: asyncFacility
            },
            settings: {
              sessionTtlMs: pending.sessionTtlMs,
              rememberMeTtlMs: pending.rememberMeTtlMs
            }
          })
          .then(function () {
            var capable = false;
            try {
              capable = __keecoDeviceExecution('window-capable') === true;
            } catch (_) {
              /* older optional facility */
            }
            if (
              capable &&
              typeof engine.enterDeviceWindow === 'function' &&
              typeof engine.leaveDeviceWindow === 'function'
            ) {
              __keecoDeviceExecution('window-enable');
              deviceExecutionFacility.renewWindow = function (binding, fence) {
                __keecoDeviceExecution('window-renew', binding, fence);
              };
              deviceExecutionFacility.stopWindow = function (id) {
                __keecoDeviceExecution('window-stop', id);
              };
              deviceExecutionFacility.finishWindow = function (id) {
                __keecoDeviceExecution('window-finish', id);
              };
              deviceExecutionFacility.cleanupWindow = function (binding) {
                return __keecoDeviceExecution('window-cleanup', binding);
              };
            }
          });
      case 'invoke':
        engine.invoke(pending.entry, pending.payload, pending.callId);
        return null;
      case 'cancel':
        return engine.cancel(pending.callId);
      case 'state':
        return engine.state();
      case 'drain':
        return engine.drain();
      case 'suspend':
        return engine.suspend();
      case 'resume':
        return engine.resume();
      case 'device-window-enter':
        return engine.enterDeviceWindow();
      case 'device-window-leave':
        return engine.leaveDeviceWindow();
      case 'close':
        return engine.close();
      default:
        throw new Error('unknown dispatch method');
    }
  };
  // Evaluation completion is not lifecycle completion. Settle the native
  // waiter only after the original engine Promise resolves or rejects.
  globalThis.__keecoLifecycle = function (method) {
    Promise.resolve()
      .then(function () {
        return globalThis.__keecoCall(method);
      })
      .then(
        function () {
          __keecoLifecycleSettled(null);
        },
        function (error) {
          __keecoLifecycleSettled(
            String((error && error.message) || 'trusted lifecycle failed').slice(0, 1024)
          );
        }
      );
  };
})();
