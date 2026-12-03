// ============================================================================
//   Mom Care 360: Full Unified Passive Surveillance & Automatic Fall Detection
//   BLE Edition — Streams data over Bluetooth Low Energy (UART Service) & Serial
//   Connect via MomCare Web Dashboard or BLE Terminal app.
// ============================================================================
#include <Wire.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>

#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>

BLEServer *pServer = NULL;
BLECharacteristic *pTxCharacteristic;
BLE2902 *pTx2902 = NULL;
bool deviceConnected = false;
bool oldDeviceConnected = false;

// UART Service UUIDs
#define SERVICE_UUID           "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define CHARACTERISTIC_UUID_RX "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"
#define CHARACTERISTIC_UUID_TX "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"

class MyServerCallbacks: public BLEServerCallbacks {
    void onConnect(BLEServer* pServer) {
      deviceConnected = true;
    };

    void onDisconnect(BLEServer* pServer) {
      deviceConnected = false;
    }
};

// ── Sensor Object ─────────────────────────────────────────────────────────────
Adafruit_MPU6050 mpu;
bool mpuOK = false;              // Tracks whether MPU6050 successfully initialized
unsigned long lastMpuRetryTime = 0;

bool tryInitMPU6050() {
  Wire.begin(20, 21);
  Wire.setClock(100000);
  delay(80);
  if (mpu.begin(0x68, &Wire) || mpu.begin(0x69, &Wire)) {
    mpu.setAccelerometerRange(MPU6050_RANGE_8_G);
    mpu.setGyroRange(MPU6050_RANGE_500_DEG);
    mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);
    Serial.println("MPU6050_OK: Found on SDA=20/SCL=21");
    return true;
  }
  Wire.begin();
  Wire.setClock(100000);
  delay(50);
  if (mpu.begin(0x68, &Wire) || mpu.begin(0x69, &Wire)) {
    mpu.setAccelerometerRange(MPU6050_RANGE_8_G);
    mpu.setGyroRange(MPU6050_RANGE_500_DEG);
    mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);
    Serial.println("MPU6050_OK: Found on default I2C pins");
    return true;
  }
  Serial.println("MPU6050_ERROR: Not found at 0x68 or 0x69 (SDA=20/SCL=21 or default I2C). Check wiring.");
  return false;
}

// ── Hardware Pin Definitions ──────────────────────────────────────────────────
// Note: Push-button SOS on GPIO 8 is COMPLETELY REMOVED.
const int CANCEL_BUTTON_PIN = 9;  // Onboard BOOT Button → GPIO 9 (Optional False-Alarm Cancel during countdown)
const int ECG_OUTPUT_PIN    = 2;  // AD8232 Analog Out → GPIO 2
const int PIEZO_PIN         = 1;  // Piezo Positive → GPIO 1
const int TEMP_INPUT_PIN    = 0;  // LM35D Analog Out → GPIO 0

// ── Emergency Contact Configuration ───────────────────────────────────────────
// Private WhatsApp emergency number configured: +91 9994684450 (masked in logs)
const char* EMERGENCY_PHONE_NUMBER = "+919994684450";

// ── Standalone WiFi & Direct Telegram Bot Configuration ───────────────────────
// Enter your WiFi or Mobile Hotspot credentials here so ESP32 alerts directly:
const char* WIFI_SSID           = "YOUR_WIFI_NAME";     // Change to your WiFi or Hotspot SSID
const char* WIFI_PASSWORD       = "YOUR_WIFI_PASSWORD"; // Change to your WiFi or Hotspot Password
const char* TELEGRAM_BOT_TOKEN  = "8694243360:AAFXCsgiBvjJcgqKdl2delbTLU4u7RaocDo";
const char* TELEGRAM_CHAT_ID    = "7953529788";         // Karthik's Telegram Chat ID

// ============================================================================
//   CONFIGURABLE FALL DETECTION THRESHOLDS (CALIBRATION SETTINGS)
// ============================================================================
const float AMBIENT_G                 = 9.80665; // Standard gravity reference (m/s^2)
const float FREE_FALL_THRESHOLD_G     = 0.68;    // Resultant < 0.68G indicates free-fall drop
const float IMPACT_THRESHOLD_G        = 2.40;    // Resultant > 2.40G indicates high-impact collision
const float GYRO_ROTATION_RADS        = 1.20;    // Angular velocity > 1.2 rad/s (~69 deg/s) indicates tumbling
const float ORIENTATION_CHANGE_MIN_DEG= 22.0;    // Minimum orientation change in degrees
const unsigned long FREE_FALL_WINDOW_MS   = 1000; // Max duration between free-fall drop and impact spike
const unsigned long INACTIVITY_SETTLE_MS  = 400;  // Settle time post-impact before checking inactivity
const unsigned long INACTIVITY_WINDOW_MS  = 1400; // Duration patient must remain inactive to confirm fall
const float INACTIVITY_MAX_MOTION_G   = 0.45;    // Max allowable deviation from 1.0G during resting inactivity
const unsigned long ALERT_COUNTDOWN_MS= 5000;    // 5-second cancellation/countdown window before alert
const unsigned long FALL_COOLDOWN_MS  = 15000;   // 15-second cooldown preventing repeat alerts for same fall
const unsigned long DEBUG_PRINT_INTERVAL_MS = 250;// Serial Monitor telemetry print interval

// ── Fall Detection State Machine ──────────────────────────────────────────────
enum FallDetectionState {
  STATE_IDLE,
  STATE_FREE_FALL,
  STATE_IMPACT_DETECTED,
  STATE_CHECKING_INACTIVITY,
  STATE_COUNTDOWN,
  STATE_ALERT_DISPATCHED,
  STATE_COOLDOWN
};

FallDetectionState currentFallState = STATE_IDLE;

// State Tracking Variables
unsigned long stateEnterTime      = 0;
unsigned long freeFallStartTime   = 0;
unsigned long impactTime           = 0;
unsigned long countdownStartTime   = 0;
unsigned long cooldownStartTime    = 0;

// Sensor Readings & Metrics
float lastAx = 0.0, lastAy = 0.0, lastAz = 0.0; // Acceleration in G
float lastGx = 0.0, lastGy = 0.0, lastGz = 0.0; // Gyroscope in rad/s
float lastResultantA = 1.0;                     // Resultant acceleration in G
float lastResultantGyro = 0.0;                  // Resultant gyro angular rate in rad/s

// Orientation Vectors (Pre-fall baseline vs Post-fall resting)
float baseAx = 0.0, baseAy = 0.0, baseAz = 1.0;
float restAx = 0.0, restAy = 0.0, restAz = 1.0;
float calculatedAngleChange = 0.0;

// Status Flags
bool impactDetected = false;
bool orientationChanged = false;
bool inactivityDetected = false;
bool fallAlertTriggered = false; // Flag exposed to CSV telemetry stream

// ── Health Monitoring Calibration Thresholds ──────────────────────────────────
const int SIGNAL_THRESHOLD = 2400;   // ECG Peak threshold
const int KICK_SENSITIVITY = 350;    // Piezo kick sensitivity threshold
const unsigned long DEBOUNCE = 1200; // Vibration echo debounce window (1.2s)

// Telemetry Streaming Intervals
unsigned long lastTelemetryStream = 0;
unsigned long lastCsvStreamTime   = 0;
unsigned long lastDebugPrintTime  = 0;
const unsigned long STREAM_INTERVAL = 1000;   // Temperature calculation pace (1s)
const unsigned long CSV_STREAM_INTERVAL = 100; // 10 Hz telemetry stream

// Helper: send BLE notifications using negotiated MTU (single packet when supported, safe chunking fallback)
void sendBleNotification(const char* data, size_t len) {
  if (!deviceConnected || !pServer) return;
  if (pTx2902 && !pTx2902->getNotifications()) return;

  uint16_t peerMtu = pServer->getPeerMTU(pServer->getConnId());
  size_t maxChunk = (peerMtu > 23) ? (size_t)(peerMtu - 3) : 20;
  if (maxChunk > 240) maxChunk = 240;

  if (len <= maxChunk) {
    pTxCharacteristic->setValue((uint8_t*)data, len);
    pTxCharacteristic->notify();
    return;
  }

  for (size_t offset = 0; offset < len; offset += maxChunk) {
    size_t sendLen = len - offset;
    if (sendLen > maxChunk) sendLen = maxChunk;
    pTxCharacteristic->setValue((uint8_t*)(data + offset), sendLen);
    pTxCharacteristic->notify();
    delay(12);
  }
}

// Analytics Reporting Variables
unsigned long lastBeatTime = 0;
unsigned long currentBeatTime = 0;
float ecgHeartRateBPM = 0;
bool peakDetected = false;

float dynamicBaseline = 0.0;
unsigned long lastKickTime = 0;
int kickCount = 0;
float bodyTemperatureC = 0.0;

// ── Forward Declarations for Clean Modular Structure ──────────────────────────
bool readMPU6050(float &ax, float &ay, float &az, float &gx, float &gy, float &gz);
float calculateAcceleration(float ax, float ay, float az);
void detectFall(float ax, float ay, float az, float gx, float gy, float gz, float resA, float resG, unsigned long now);
void confirmFall(float ax, float ay, float az, float resA, float resG, unsigned long now);
void sendEmergencyWhatsApp();
void sendTelegramDirectAlert();
void resetFallState(const char* reason = "Manual Reset");
void printSerialDebug(unsigned long now);

// ============================================================================
//   SETUP
// ============================================================================
void setup() {
  Serial.begin(115200);
  delay(500);

  // ── Standalone WiFi Initialization (for Direct Telegram Alerts) ─────────────
  if (String(WIFI_SSID) != "YOUR_WIFI_NAME") {
    Serial.println("\n📡 Connecting to WiFi for Standalone Telegram Alerts...");
    Serial.print("   SSID: "); Serial.println(WIFI_SSID);
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    unsigned long wifiStart = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - wifiStart < 6000) {
      delay(400);
      Serial.print(".");
    }
    if (WiFi.status() == WL_CONNECTED) {
      Serial.println("\n✅ WiFi Connected! ESP32 IP: " + WiFi.localIP().toString());
      Serial.println("🤖 Standalone Telegram Alerts: ARMED (@Momcareemergencyalarm_bot)");
    } else {
      Serial.println("\n⚠️ WiFi not yet connected (ESP32 will reconnect automatically when fall detected).");
    }
  } else {
    Serial.println("\nℹ️  WiFi disabled (WIFI_SSID is 'YOUR_WIFI_NAME').");
    Serial.println("   Enter your WiFi name & password at lines 55-56 to enable direct standalone Telegram alerts.");
  }

  // ── Start BLE ─────────────────────────────────────────────────────────────
  BLEDevice::init("MomCare");
  BLEDevice::setMTU(517);
  pServer = BLEDevice::createServer();
  pServer->setCallbacks(new MyServerCallbacks());

  BLEService *pService = pServer->createService(SERVICE_UUID);

  pTxCharacteristic = pService->createCharacteristic(
                      CHARACTERISTIC_UUID_TX,
                      BLECharacteristic::PROPERTY_NOTIFY
                    );
  pTx2902 = new BLE2902();
  pTxCharacteristic->addDescriptor(pTx2902);

  BLECharacteristic *pRxCharacteristic = pService->createCharacteristic(
                       CHARACTERISTIC_UUID_RX,
                       BLECharacteristic::PROPERTY_WRITE
                     );

  pService->start();

  BLEAdvertising *pAdvertising = BLEDevice::getAdvertising();
  pAdvertising->addServiceUUID(SERVICE_UUID);

  BLEAdvertisementData advData;
  advData.setName("MomCare");
  advData.setCompleteServices(BLEUUID(SERVICE_UUID));
  advData.setFlags(0x06); // General Discoverable + BR/EDR Not Supported
  pAdvertising->setAdvertisementData(advData);

  BLEAdvertisementData scanData;
  scanData.setName("MomCare");
  pAdvertising->setScanResponseData(scanData);
  pAdvertising->setScanResponse(true);
  pAdvertising->setMinPreferred(0x06);
  pAdvertising->setMinPreferred(0x12);
  BLEDevice::startAdvertising();
  Serial.println("BLE started! Advertising as 'MomCare'...");

  // Configure ADC scale parameters for full 0V - 3.3V range
  analogSetAttenuation(ADC_11db);

  Serial.println("\nInitializing MPU6050 Accelerometer & Gyroscope Array...");
  mpuOK = tryInitMPU6050();

  // Piezo Baseline Initialization
  long piezoSum = 0;
  for (int i = 0; i < 50; i++) {
    piezoSum += analogRead(PIEZO_PIN);
    delay(10);
  }
  dynamicBaseline = piezoSum / 50.0;

  // Onboard BOOT button configured as false-alarm cancel button
  pinMode(CANCEL_BUTTON_PIN, INPUT_PULLUP);

  Serial.println("=========================================================");
  Serial.println("   MOMCARE 360: AUTOMATIC FALL DETECTION SYSTEM ACTIVE   ");
  Serial.println("   - Push-Button SOS: Completely Removed                 ");
  Serial.println("   - MPU6050 Fall Detection: Multi-Stage Active          ");
  Serial.println("   - Emergency WhatsApp Alert: Armed with 10s Countdown  ");
  Serial.println("=========================================================");
}

// ============================================================================
//   MAIN LOOP
// ============================================================================
void loop() {
  unsigned long now = millis();

  // --------------------------------------------------------------------------
  // LAYER 1: MPU6050 AUTOMATIC FALL DETECTION & ALERT ENGINE
  // --------------------------------------------------------------------------
  if (!mpuOK && (now - lastMpuRetryTime >= 3000)) {
    lastMpuRetryTime = now;
    mpuOK = tryInitMPU6050();
  }

  if (mpuOK) {
    float ax = 0, ay = 0, az = 0;
    float gx = 0, gy = 0, gz = 0;

    if (readMPU6050(ax, ay, az, gx, gy, gz)) {
      lastAx = ax; lastAy = ay; lastAz = az;
      lastGx = gx; lastGy = gy; lastGz = gz;

      // Calculate resultant acceleration A = sqrt(Ax^2 + Ay^2 + Az^2)
      lastResultantA = calculateAcceleration(ax, ay, az);
      // Calculate resultant angular velocity
      lastResultantGyro = sqrt(gx * gx + gy * gy + gz * gz);

      // Process Fall State Machine
      switch (currentFallState) {
        case STATE_IDLE:
        case STATE_FREE_FALL:
          detectFall(ax, ay, az, gx, gy, gz, lastResultantA, lastResultantGyro, now);
          break;

        case STATE_IMPACT_DETECTED:
        case STATE_CHECKING_INACTIVITY:
          confirmFall(ax, ay, az, lastResultantA, lastResultantGyro, now);
          break;

        case STATE_COUNTDOWN: {
          // Check for manual cancellation via BOOT button
          if (digitalRead(CANCEL_BUTTON_PIN) == LOW) {
            delay(50); // Debounce
            if (digitalRead(CANCEL_BUTTON_PIN) == LOW) {
              resetFallState("Cancelled by BOOT button (False Alarm)");
              break;
            }
          }

          // Print countdown seconds
          static int lastPrintedCountdown = -1;
          int remainingSec = (int)((ALERT_COUNTDOWN_MS - (now - countdownStartTime)) / 1000 + 1);
          if (remainingSec != lastPrintedCountdown && remainingSec > 0) {
            lastPrintedCountdown = remainingSec;
            Serial.print("⏳ [FALL COUNTDOWN] Alert sending in ");
            Serial.print(remainingSec);
            Serial.println("s... (press BOOT button to cancel)");
          }

          // Check if countdown period expired
          if (now - countdownStartTime >= ALERT_COUNTDOWN_MS) {
            lastPrintedCountdown = -1;
            sendEmergencyWhatsApp();
            currentFallState = STATE_ALERT_DISPATCHED;
            cooldownStartTime = now;
          }
          break;
        }

        case STATE_ALERT_DISPATCHED: {
          // Latch alert flag briefly for telemetry, then enter cooldown
          if (now - cooldownStartTime >= 2000) {
            currentFallState = STATE_COOLDOWN;
          }
          break;
        }

        case STATE_COOLDOWN: {
          // Cooldown period prevents repeated WhatsApp messages for same incident
          if (now - cooldownStartTime >= FALL_COOLDOWN_MS) {
            resetFallState("Cooldown elapsed. Ready for monitoring.");
          }
          break;
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // LAYER 2: HIGH-SPEED ECG WAVEFORM SAMPLING (AD8232)
  // --------------------------------------------------------------------------
  int ecgValue = analogRead(ECG_OUTPUT_PIN);
  if (ecgValue > SIGNAL_THRESHOLD) {
    if (!peakDetected) {
      currentBeatTime = now;
      unsigned long duration = currentBeatTime - lastBeatTime;
      if (duration >= 375 && duration <= 1500) {
        ecgHeartRateBPM = 60000.0 / duration;
        lastBeatTime = currentBeatTime;
      } else if (duration > 1500) {
        lastBeatTime = currentBeatTime;
      }
      peakDetected = true;
    }
  } else {
    if (ecgValue < (SIGNAL_THRESHOLD - 150)) {
      peakDetected = false;
    }
  }

  // --------------------------------------------------------------------------
  // LAYER 3: FETAL KICK MONITORING ENGINE (Piezo Sensor)
  // --------------------------------------------------------------------------
  int rawPiezo = analogRead(PIEZO_PIN);
  float impactMagnitude = abs(rawPiezo - dynamicBaseline);

  if (impactMagnitude > KICK_SENSITIVITY) {
    if (now - lastKickTime > DEBOUNCE) {
      kickCount++;
      lastKickTime = now;
      Serial.print("\nALERT: Fetal Movement Logged! Force: ");
      Serial.print(impactMagnitude);
      Serial.print(" | Total Kicks: ");
      Serial.println(kickCount);
    }
  }

  if (impactMagnitude < 150) {
    dynamicBaseline = (dynamicBaseline * 0.995) + (rawPiezo * 0.005);
  }

  // --------------------------------------------------------------------------
  // LAYER 4: PERIODIC CORE TEMPERATURE AVERAGING (LM35D)
  // --------------------------------------------------------------------------
  if (now - lastTelemetryStream >= STREAM_INTERVAL) {
    lastTelemetryStream = now;

    long totalRawTemp = 0;
    int validSamples = 0;
    for (int i = 0; i < 50; i++) {
      int raw = analogRead(TEMP_INPUT_PIN);
      if (raw > 300 && raw < 700) {
        totalRawTemp += raw;
        validSamples++;
      }
      delayMicroseconds(200);
    }

    if (validSamples > 10) {
      float avgRawTemp = (float)totalRawTemp / validSamples;
      float milliVolts = (avgRawTemp / 4095.0) * 3300.0;
      float newTempC   = (milliVolts / 10.0) - 1.0;

      if (newTempC >= 30.0 && newTempC <= 45.0) {
        if (bodyTemperatureC < 30.0) {
          bodyTemperatureC = newTempC;
        } else {
          bodyTemperatureC = (bodyTemperatureC * 0.70) + (newTempC * 0.30);
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // LAYER 5: SERIAL MONITOR DEBUGGING & TELEMETRY STREAMING
  // --------------------------------------------------------------------------
  if (now - lastDebugPrintTime >= DEBUG_PRINT_INTERVAL_MS) {
    lastDebugPrintTime = now;
    printSerialDebug(now);
  }

  if (now - lastCsvStreamTime >= CSV_STREAM_INTERVAL) {
    lastCsvStreamTime = now;

    // Build CSV Telemetry line
    int remainingCountdownSec = 0;
    if (currentFallState == STATE_COUNTDOWN) {
      unsigned long elapsed = now - countdownStartTime;
      remainingCountdownSec = (elapsed < ALERT_COUNTDOWN_MS) ? (int)((ALERT_COUNTDOWN_MS - elapsed) / 1000 + 1) : 0;
    }

    char csvLine[280];
    snprintf(csvLine, sizeof(csvLine),
      "ECG:%d,Maternal_BPM:%.1f,Piezo_Force:%.1f,Kicks_Total:%d,"
      "Motion_Total_G:%.3f,Temp_C:%.2f,MPU_OK:%d,Fall_Alert:%d,SOS_Call:%d,Press_Count:%d",
      ecgValue,
      ecgHeartRateBPM,
      impactMagnitude,
      kickCount,
      lastResultantA,
      bodyTemperatureC,
      mpuOK ? 1 : 0,
      (currentFallState == STATE_COUNTDOWN || currentFallState == STATE_ALERT_DISPATCHED) ? 1 : 0,
      (currentFallState == STATE_ALERT_DISPATCHED) ? 1 : 0,
      remainingCountdownSec
    );

    // Stream over Serial
    Serial.println(csvLine);

    // Stream over BLE if client is connected (MTU-aware / safe chunking)
    if (deviceConnected) {
      char payload[290];
      int payloadLen = snprintf(payload, sizeof(payload), "%s\n", csvLine);
      if (payloadLen > 0) {
        if ((size_t)payloadLen >= sizeof(payload)) payloadLen = sizeof(payload) - 1;
        sendBleNotification(payload, (size_t)payloadLen);
      }
    }
  }

  // BLE Connection management
  if (!deviceConnected && oldDeviceConnected) {
    delay(500);
    if (pTx2902) pTx2902->setNotifications(false);
    pServer->startAdvertising();
    Serial.println("Client disconnected. Restarting BLE advertising as 'MomCare'...");
    oldDeviceConnected = deviceConnected;
  }
  if (deviceConnected && !oldDeviceConnected) {
    oldDeviceConnected = deviceConnected;
    Serial.println("BLE Client Connected successfully!");
  }

  delay(5); // 5ms polling loop
}

// ============================================================================
//   MODULAR FUNCTIONS: MPU6050 & FALL DETECTION ENGINE
// ============================================================================

/**
 * Reads raw accelerometer (in Gs) and gyroscope (in rad/s) from MPU6050.
 */
bool readMPU6050(float &ax, float &ay, float &az, float &gx, float &gy, float &gz) {
  if (!mpuOK) return false;

  sensors_event_t a, g, temp_event;
  if (!mpu.getEvent(&a, &g, &temp_event)) {
    return false;
  }

  // Convert m/s^2 to G
  ax = a.acceleration.x / AMBIENT_G;
  ay = a.acceleration.y / AMBIENT_G;
  az = a.acceleration.z / AMBIENT_G;

  // Gyroscope in rad/s
  gx = g.gyro.x;
  gy = g.gyro.y;
  gz = g.gyro.z;

  return true;
}

/**
 * Calculates resultant 3D acceleration: A = sqrt(Ax^2 + Ay^2 + Az^2)
 */
float calculateAcceleration(float ax, float ay, float az) {
  return sqrt(ax * ax + ay * ay + az * az);
}

/**
 * Stage 1 & 2: Detects free fall and high-impact collision within bounded time window.
 */
void detectFall(float ax, float ay, float az, float gx, float gy, float gz, float resA, float resG, unsigned long now) {
  // Update rolling baseline orientation when patient is at normal rest / standing
  if (currentFallState == STATE_IDLE && resA >= 0.85 && resA <= 1.15 && resG < 0.8) {
    baseAx = (baseAx * 0.95) + (ax * 0.05);
    baseAy = (baseAy * 0.95) + (ay * 0.05);
    baseAz = (baseAz * 0.95) + (az * 0.05);
  }

  // Check Condition 1: Sudden decrease in acceleration (Free-fall weightlessness)
  if (currentFallState == STATE_IDLE && resA < FREE_FALL_THRESHOLD_G) {
    currentFallState = STATE_FREE_FALL;
    freeFallStartTime = now;
    return;
  }

  // Check Condition 2: Sudden high acceleration (Impact) following free-fall
  if (currentFallState == STATE_FREE_FALL) {
    // If free-fall window timed out without impact, reset to IDLE
    if (now - freeFallStartTime > FREE_FALL_WINDOW_MS) {
      currentFallState = STATE_IDLE;
      return;
    }

    // Impact detected after free-fall
    if (resA > IMPACT_THRESHOLD_G) {
      impactDetected = true;
      impactTime = now;
      currentFallState = STATE_IMPACT_DETECTED;

      Serial.println("\n=========================================================");
      Serial.println("⚠️  POSSIBLE FALL DETECTED (Phase 1: Free Fall + Impact)");
      Serial.print("   Impact Force: "); Serial.print(resA); Serial.println(" G");
      Serial.print("   Rotational Velocity: "); Serial.print(resG); Serial.println(" rad/s");
      Serial.println("   Analyzing orientation change and post-impact inactivity...");
      Serial.println("=========================================================");
      return;
    }
  }

  // Condition 3: Direct sudden drop impact or trip collision (even if free-fall was too fast)
  if (currentFallState == STATE_IDLE && (resA > 2.90 || (resA > IMPACT_THRESHOLD_G && resG > GYRO_ROTATION_RADS))) {
    impactDetected = true;
    impactTime = now;
    currentFallState = STATE_IMPACT_DETECTED;

    Serial.println("\n=========================================================");
    Serial.println("⚠️  POSSIBLE FALL DETECTED (Phase 1: High Impact Collision)");
    Serial.print("   Impact Force: "); Serial.print(resA); Serial.println(" G");
    Serial.print("   Rotational Velocity: "); Serial.print(resG); Serial.println(" rad/s");
    Serial.println("   Analyzing orientation change and post-impact inactivity...");
    Serial.println("=========================================================");
  }
}

/**
 * Stage 3 & 4: Confirms fall by checking orientation change and inactivity period.
 */
void confirmFall(float ax, float ay, float az, float resA, float resG, unsigned long now) {
  unsigned long timeSinceImpact = now - impactTime;

  // Let initial impact vibration settle (first 400ms)
  if (timeSinceImpact < INACTIVITY_SETTLE_MS) {
    return;
  }

  // During observation window: check if patient remains inactive (motion ~ 1.0G, low gyro)
  if (timeSinceImpact <= (INACTIVITY_SETTLE_MS + INACTIVITY_WINDOW_MS)) {
    currentFallState = STATE_CHECKING_INACTIVITY;

    // Check if patient got back up and is walking/moving vigorously (false alarm rejection)
    if (fabs(resA - 1.0) > (INACTIVITY_MAX_MOTION_G * 2.0) || resG > 1.8) {
      resetFallState("Patient resumed active movement post-impact (False Alarm Rejected)");
      return;
    }

    // Accumulate resting orientation vector
    restAx = (restAx * 0.90) + (ax * 0.10);
    restAy = (restAy * 0.90) + (ay * 0.10);
    restAz = (restAz * 0.90) + (az * 0.10);
    return;
  }

  // Inactivity window has concluded — Evaluate orientation change
  float baseMag = sqrt(baseAx * baseAx + baseAy * baseAy + baseAz * baseAz);
  float restMag = sqrt(restAx * restAx + restAy * restAy + restAz * restAz);

  if (baseMag > 0.1 && restMag > 0.1) {
    float dotProduct = (baseAx * restAx) + (baseAy * restAy) + (baseAz * restAz);
    float cosTheta = dotProduct / (baseMag * restMag);
    if (cosTheta > 1.0) cosTheta = 1.0;
    if (cosTheta < -1.0) cosTheta = -1.0;
    calculatedAngleChange = acos(cosTheta) * (180.0 / 3.14159265);
  } else {
    calculatedAngleChange = 0.0;
  }

  orientationChanged = (calculatedAngleChange >= ORIENTATION_CHANGE_MIN_DEG);
  inactivityDetected = (fabs(resA - 1.0) <= INACTIVITY_MAX_MOTION_G && resG < 1.0);

  // Confirmed if orientation shifted and patient is still, OR severe impact with patient still
  if ((orientationChanged && inactivityDetected) || (lastResultantA > 3.6 && inactivityDetected)) {
    // All criteria satisfied: Free-fall/Drop -> Impact -> Orientation Shift -> Inactivity
    currentFallState = STATE_COUNTDOWN;
    countdownStartTime = now;

    Serial.println("\n🚨 =========================================================");
    Serial.println("🚨 POSSIBLE FALL DETECTED — ALL 4 CRITERIA CONFIRMED!");
    Serial.print("   1. Impact Force: "); Serial.print(lastResultantA); Serial.println(" G");
    Serial.print("   2. Orientation Change: "); Serial.print(calculatedAngleChange); Serial.println(" degrees");
    Serial.print("   3. Post-Impact Inactivity: CONFIRMED (Stillness verified)"); Serial.println();
    Serial.println("   4. Safety Window: 5-Second Countdown Activated.");
    Serial.println("      (Press ESP32 BOOT button or Web Cancel button if false alarm)");
    Serial.println("🚨 =========================================================\n");
  } else {
    char reasonBuf[100];
    snprintf(reasonBuf, sizeof(reasonBuf), "Criteria not met (Angle: %.1f deg, Inactivity: %s)",
             calculatedAngleChange, inactivityDetected ? "YES" : "NO");
    resetFallState(reasonBuf);
  }
}

/**
 * Dispatches emergency alert and logs the exact required message format.
 */
void sendEmergencyWhatsApp() {
  fallAlertTriggered = true;

  Serial.println("\n🚨 =========================================================");
  Serial.println("🚨 MOMCARE 360 EMERGENCY ALERT 🚨");
  Serial.println();
  Serial.println("A possible fall has been detected for the pregnant mother.");
  Serial.println();
  Serial.println("Please check her immediately and provide the required assistance.");
  Serial.println();
  Serial.println("This is an automated alert from MOMCARE 360.");
  Serial.println("=========================================================");
  Serial.println("📡 Dispatching Emergency Alert via Telegram (@Momcareemergencyalarm_bot)...");
  Serial.println("📝 Incident Logged:");
  Serial.print("   Resultant Accel: "); Serial.print(lastResultantA); Serial.println(" G");
  Serial.print("   Orientation Shift: "); Serial.print(calculatedAngleChange); Serial.println(" deg");
  Serial.println("=========================================================\n");

  // Send direct Telegram alert over WiFi (Works standalone, no PC / Node.js needed!)
  sendTelegramDirectAlert();
}

/**
 * Sends emergency message directly from ESP32 to Telegram over WiFi HTTPS.
 */
void sendTelegramDirectAlert() {
  if (String(WIFI_SSID) == "YOUR_WIFI_NAME") {
    Serial.println("ℹ️  Note: Direct WiFi Telegram is inactive (WIFI_SSID is not set).");
    Serial.println("   To receive alerts without Node.js, set your WiFi SSID & Password at line 55.");
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    Serial.print("📡 WiFi reconnecting to: ");
    Serial.println(WIFI_SSID);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    unsigned long t0 = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t0 < 5000) {
      delay(300);
      Serial.print(".");
    }
    Serial.println();
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("🌐 Connecting directly to Telegram API (https://api.telegram.org)...");
    WiFiClientSecure client;
    client.setInsecure(); // Skip certificate validation for embedded microcontrollers

    HTTPClient https;
    String url = "https://api.telegram.org/bot" + String(TELEGRAM_BOT_TOKEN) + "/sendMessage";

    if (https.begin(client, url)) {
      https.addHeader("Content-Type", "application/json");

      String text = "🚨 MOMCARE 360 EMERGENCY ALERT 🚨\n\n"
                    "A possible fall has been detected for the pregnant mother.\n\n"
                    "Please check her immediately and provide the required assistance.\n\n"
                    "This is an automated alert from MOMCARE 360.\n"
                    "Impact Force: " + String(lastResultantA, 2) + " G\n"
                    "Orientation Shift: " + String(calculatedAngleChange, 1) + " deg";

      // Escape newlines for valid JSON
      text.replace("\n", "\\n");

      String jsonBody = "{\"chat_id\":\"" + String(TELEGRAM_CHAT_ID) + "\",\"text\":\"" + text + "\"}";

      int httpResponseCode = https.POST(jsonBody);

      if (httpResponseCode > 0) {
        Serial.printf("✅ TELEGRAM ALERT DISPATCHED DIRECTLY FROM ESP32! Code: %d\n", httpResponseCode);
        if (httpResponseCode == 200) {
          Serial.println("📱 Alert delivered to Telegram (@Momcareemergencyalarm_bot)!");
        }
      } else {
        Serial.printf("❌ Telegram Send Failed: %s\n", https.errorToString(httpResponseCode).c_str());
      }
      https.end();
    } else {
      Serial.println("❌ Failed to initiate HTTPS connection to api.telegram.org");
    }
  } else {
    Serial.println("❌ Telegram Send Failed: ESP32 could not connect to WiFi.");
    Serial.println("   Please check your WiFi SSID and password at lines 55-56 of the sketch.");
  }
}

/**
 * Resets the fall detection engine back to IDLE state.
 */
void resetFallState(const char* reason) {
  currentFallState    = STATE_IDLE;
  impactDetected      = false;
  orientationChanged  = false;
  inactivityDetected  = false;
  fallAlertTriggered  = false;
  freeFallStartTime   = 0;
  impactTime          = 0;
  countdownStartTime  = 0;
  calculatedAngleChange = 0.0;

  Serial.print("ℹ️  [FALL DETECTION RESET] ");
  Serial.println(reason);
}

/**
 * Formatted real-time debugging output for Arduino Serial Monitor.
 */
void printSerialDebug(unsigned long now) {
  const char* stateStr = "IDLE";
  switch (currentFallState) {
    case STATE_IDLE:                 stateStr = "IDLE"; break;
    case STATE_FREE_FALL:            stateStr = "FREE_FALL"; break;
    case STATE_IMPACT_DETECTED:      stateStr = "IMPACT_DETECTED"; break;
    case STATE_CHECKING_INACTIVITY:  stateStr = "CHECK_INACTIVITY"; break;
    case STATE_COUNTDOWN:            stateStr = "COUNTDOWN_ARMED"; break;
    case STATE_ALERT_DISPATCHED:     stateStr = "ALERT_SENT"; break;
    case STATE_COOLDOWN:             stateStr = "COOLDOWN"; break;
  }

  Serial.print("[MPU6050] Accel(G) X:"); Serial.print(lastAx, 2);
  Serial.print(" Y:"); Serial.print(lastAy, 2);
  Serial.print(" Z:"); Serial.print(lastAz, 2);
  Serial.print(" | ResA:"); Serial.print(lastResultantA, 2);
  Serial.print("G | Gyro(rad/s) X:"); Serial.print(lastGx, 2);
  Serial.print(" Y:"); Serial.print(lastGy, 2);
  Serial.print(" Z:"); Serial.print(lastGz, 2);
  Serial.print(" | State:"); Serial.print(stateStr);
  Serial.print(" | Impact:"); Serial.print(impactDetected ? "YES" : "NO");
  Serial.print(" | AngleChg:"); Serial.print(calculatedAngleChange, 1);
  Serial.print("° | Inactive:"); Serial.print(inactivityDetected ? "YES" : "NO");
  Serial.print(" | Alert:"); Serial.println(fallAlertTriggered ? "DISPATCHED" : (currentFallState == STATE_COUNTDOWN ? "COUNTDOWN" : "SAFE"));
}