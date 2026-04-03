"use strict"
require('dotenv').config()
const path = require('path');
const logger = require('morgan');
const express = require('express');
const cookieParser = require('cookie-parser');
const _ = require('lodash');
const moment = require('moment-timezone');
const restAPIs = require('./rest_apis');
const poshmarkAPIs = require('./poshmark_apis');
const mercariAPIs = require('./mercari_apis');
const depopAPIs = require('./depop_apis');
const kidizenAPIs = require('./kidizen_apis');
const grailedAPIs = require('./grailed_apis');
const vintedAPIs = require('./vinted_apis');
const etsyAPIs = require('./etsy_apis');
const scheduleAPIs = require('./scheduler');
const stripeAPIs = require('./stripe_apis');
const ebayAPIs = require('./ebay_apis');
const vendooAPIs = require('./vendoo_apis');
const shopifyAPIs = require('./shopify_apis');
const geminiAPIs = require('./gemini_apis');
const whatnotAPIs = require('./whatnot_apis');
const Strings = require('./strings').Strings;
const fs = require('fs-extra');
const os = require('os');
const cors = require("cors");
const { createServer } = require("http");
const { Server } = require("socket.io");
const { spawn } = require('child_process');
const utils = require('./utils');
const { pool, promisePool } = require('./db_connection');
const rateLimit = require('express-rate-limit');
const syswidecas = require('syswide-cas');
const { MARKETS } = require('./consts');
const Bluebird = require('bluebird');
const { authenticateWhiteListedIPs, authenticateToken } = require("./utils");

syswidecas.addCAs([
  'root-ca.pem'
])

/* ==== ==== ==== ==== View Engine Setup ==== ==== ==== ==== */
var app = express();

// Enable 'trust proxy'
app.set('trust proxy', true);

// Create a rate limit rule
const connectLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  limit: 20, // limit each IP to 20 requests per windowMs
  message: async (req, res) => {
    const ipAddr = req.headers["x-forwarded-for"] || req.connection.remoteAddress;
    console.log("*****************Blocked bulk connecting attempts from:", ipAddr);
    return res.status(429).json({ success: false, message: "Too many attempts. You can only try 10 attempts per day." });
	},
  header: true,
  keyGenerator: (req, res) => {
    return req.headers["x-forwarded-for"] || req.connection.remoteAddress;
    // return req.ip; 
  }
});

app.use(logger('dev', { 
  skip: (req, res) => { 
    const requestUrl = req.url;
    return requestUrl.includes('updatePoshmarkItemId') || 
            requestUrl.includes('isSubscriber') || 
            requestUrl.includes('generateEbayAccessToken') ||
            requestUrl.includes('updateMercariItemIds') ||
            requestUrl.includes('updateDepopItemIds') ||
            requestUrl.includes('updateEbayItemIds') ||
            requestUrl.includes('updateGrailedItemIds') ||
            requestUrl.includes('updateKidizenItemIds') ||
            requestUrl.includes('updateVintedItemIds') ||
            requestUrl.includes('updateEtsyItemIds');
  } 
}));

//importUniversal endpoint with higher payload limit
app.use('/importUniversal', express.json({ limit: '200mb' }));
app.use('/importUniversal', express.urlencoded({ extended: false, limit: '200mb' }));
app.use('/importListing', express.json({ limit: '200mb' }));
app.use('/importListing', express.urlencoded({ extended: false, limit: '200mb' }));

app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));
app.use(cors(
  {origin: true}
));
app.use((req, res, next) => {
  const oldJson = res.json;
  
  res.json = (data) => {
    if (data?.message && (_.startsWith(data.message, 'Request failed with status code') 
      || _.startsWith(data.message, 'maxContentLength')
      || _.startsWith(data.message, 'Proxy not found')  
    )) {
      data.message = Strings.errRetry
    }

    res.json = oldJson
    return res.json(data);
  }
  next();
})

app.use(authenticateToken)

const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin: "*"
  },
  maxHttpBufferSize: 1e8, //100 MB
  pingTimeout: 60000      //1 Min
});

io.on("connection", (socket) => {
  const userId = socket.handshake.query.userId;
  socket.on("scanAllClosets", ({userId}) => restAPIs.scanAllClosets(userId))
  socket.on("disconnect", () => {
    console.log("socket disconnected:", userId)
    utils.removeSocket(userId);
  })
  
  utils.addSocket(userId, socket);
  console.log("socket connected", userId);
})

process.on('warning', (e) => {
  console.log(e.stack);
});

process.on('error', (e) => {
  console.log(e.stack);
});

process.on('uncaughtException', (err) => {
  if (err.code === "ECONNRESET") {
    if (err.config) {
      utils.writeLog('_econnreset_errors', `Request that failed: ${JSON.stringify({
        method: err.config.method,
        url: err.config.url,
        data: err.config.data,
      })}`
      , "global");
    }
  } else {
    utils.writeLog('_uncaught_exceptions', `Uncaught Exception: ${err.message} - ${err.stack}`, "global");
  }
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  if (reason?.code === "ECONNRESET") {
    if (reason.config) {
      utils.writeLog('_econnreset_errors', `Request that failed: ${JSON.stringify({
        method: reason.config.method,
        url: reason.config.url,
        data: reason.config.data,
      })}`
      , "global");
    }
  } else {
    utils.writeLog('_unhandled_rejections', `Unhandled Rejection: ${reason} - Promise: ${promise}`, "global");
  }
});

app.use((req, res, next) => {
  const originalUrl = req.originalUrl;
  if (originalUrl.includes("userRegister") ||
      originalUrl.includes("fillProxies") ||
      originalUrl.includes("getUserDetails") ||
      originalUrl.includes("updateUserProfile") ||
      originalUrl.includes("getStatisticsForPieGraph") ||
      originalUrl.includes("getTopCategories") ||
      originalUrl.includes("deleteAccount") ||
      originalUrl.includes("updatePoshmarkItemId") ||
      originalUrl.includes("getTotalSubscriptionAmount") ||
      originalUrl.includes("isSubscriber") ||
      originalUrl.includes("sendFCM") || 
      originalUrl.includes("updateMercariItemIds") ||
      originalUrl.includes("updateDepopItemIds") ||
      originalUrl.includes("updateEbayItemIds") ||
      originalUrl.includes("updateKidizenItemIds") ||
      originalUrl.includes("updateGrailedItemIds") ||
      originalUrl.includes("updateVintedItemIds") ||
      originalUrl.includes("updateEtsyItemIds") ||
      originalUrl.includes("getServerUserCount") ||
      originalUrl.includes("getPoshmarkAccount") ||
      originalUrl.includes("getMercariAccount") ||
      originalUrl.includes("getDepopAccount") ||
      originalUrl.includes("getEbayAccount") ||
      originalUrl.includes("getKidizenAccount") ||
      originalUrl.includes("getGrailedAccount") ||
      originalUrl.includes("getVintedAccount") ||
      originalUrl.includes("getEtsyAccount") ||
      originalUrl.includes("getShopifyAccount") ||
      originalUrl.includes("getWhatnotAccount") ||
      originalUrl.includes("getAllAccounts") ||
      originalUrl.includes("updateStripeCustomerId") ||
      originalUrl.includes("fillProxyRackPorts") ||
      originalUrl.includes("updateReferralCode") ||
      originalUrl.includes("addAffLinkClicks") ||
      originalUrl.includes("getErrorItems") ||
      originalUrl.includes("getSalesAnalytics") ||
      originalUrl.includes("getSalesAnalyticsByPeriod") ||
      originalUrl.includes("addCreditsFromTrial") ||
      originalUrl.includes("addCreditsFromPaid") ||
      originalUrl.includes("getCommissionRate") ||
      originalUrl.includes("isUsedFirstCommission") ||
      originalUrl.includes("updateUsedFirstCommission") ||
      originalUrl.includes("getAffiliateTypeAndRate") ||
      originalUrl.includes("ebayAccepted") ||
      originalUrl.includes("ebayDeclined") ||
      originalUrl.includes("generateEbayAccessToken") ||
      originalUrl.includes("stripeWebhook") ||
      originalUrl.includes("rerunEbayDelistAPIForSoldItems") ||
      originalUrl.includes("extendTrial") ||
      originalUrl.includes("linkedPoshAcc") ||
      originalUrl.includes("unsubscribe") ||
      originalUrl.includes("getStripeSubscription") ||
      originalUrl.includes("getCouponDetails") ||
      originalUrl.includes("applyCoupon") ||
      originalUrl.includes("getAffiliatesData") ||
      originalUrl.includes("addOldPSKSubscription") ||
      originalUrl.includes("getActiveMarketUserIds") ||
      originalUrl.includes("loginShopify") ||
      originalUrl.includes("shopify/auth_callback") ||
      originalUrl.includes("getPMDelistStatus") ||
      originalUrl.includes("completeShopifyLink") ||
      originalUrl.includes("getExportPoshInfo") ||
      originalUrl.includes("importPoshmarkAccountFromPSK") ||
      originalUrl.includes("/api/depop/search/") ||
      originalUrl.includes("/api/depop/customCategories") ||
      originalUrl.includes("/sendDepopIndividualOTLOffer")
    ) {
      next();
  } else {
    const appVersion = req.headers.app_version;
    if (!appVersion || parseInt(appVersion) < process.env.APP_VERSION) {
      return res.status(400).json({
        success: false,
        message: "You are using old version. Please update your app",
      });
    }
    next();
  }
})

pool.getConnection(async (err, conn) => {
  if (err) throw err;
  
  console.log('DB connected successfully', moment().tz("America/New_York").format("YYYY-MM-DD HH:mm"));
  if (process.env.SERVER_ENV === 'dev' || process.env.SERVER_ENV === 'live') {
    scheduleAPIs.runObservers();
    scheduleAPIs.runRelists();
    scheduleAPIs.runOTL();
    scheduleAPIs.runFollow();
    scheduleAPIs.runTrialObserver();
    scheduleAPIs.runMarketItemsValidation();
    scheduleAPIs.runPoshmarkDelist();
    scheduleAPIs.runScheduledListingOnRestart();
    
    scheduleAPIs.continueCrosslistings();
    scheduleAPIs.scheduleClearInventory();
    scheduleAPIs.scheduleRemoveInvalidInventory();
    scheduleAPIs.scheduleCheckRelistingTrial();
    scheduleAPIs.scheduleReleaseProxy();
    scheduleAPIs.scheduleUpdateCurrencyExchangeRate();
    scheduleAPIs.scheduleRemoveOldAssets();  
    scheduleAPIs.scheduleBackupDatabase();
    scheduleAPIs.scheduleRenewDailyCount();
    scheduleAPIs.scheduleDeleteDuplicatedIds();
    scheduleAPIs.scheduleDelistFailedItems();
    scheduleAPIs.resetDailyLimitForWhanot()
    
    scheduleAPIs.scheduleCheckEbayCategoryVersion();
    scheduleAPIs.scheduleEbayShippingServiceUpdate();
    scheduleAPIs.scheduleUpdateEbayOTLItems();
    scheduleAPIs.scheduleEbayDailyStatsUpdate();
    scheduleAPIs.scheduleMercariDailyStatsUpdate();
    scheduleAPIs.scheduleWhatnotDailyStatsUpdate();
    scheduleAPIs.scheduleUpdateDepopDailyStats();

    // scheduleAPIs.scheduleRefreshDepopListings();
    scheduleAPIs.scheduleUpdatePoshmarkCatalog();
    scheduleAPIs.scheduleUpdateDepopAttributes();
    scheduleAPIs.scheduleCleanDepopOTLLogs();
    scheduleAPIs.scheduleCleanDepopDailyStats();
    scheduleAPIs.scheduleUpdateGrailedCategories();
    // scheduleAPIs.scheduleUpdateKidizenCategories();
    // scheduleAPIs.scheduleUpdateVintedAttributes();
    
    // scheduleAPIs.runRecoverImages();
    scheduleAPIs.runRecoverActionRequiredForPoshmark();
    scheduleAPIs.runRecoverActionRequiredForEbay();
  }

  conn.release();
});

/* ==== ==== ==== ==== Apis Listening ==== ==== ==== ==== */
const PORT = process.env.PORT || 3010;

httpServer.listen(PORT, () => {
  console.log('Crosslisting server listening PORT ' + PORT);
  
  createRequiredDirectories();
  cacheProxies();
})

const createRequiredDirectories = async () => {
  const assetsDir = 'public/assets/';
  if (!(await fs.exists(assetsDir))) {
    await fs.mkdir(assetsDir);
  }
  let inventoryDir = 'public/assets/inventory/';
  if (!(await fs.exists(inventoryDir))) {
    await fs.mkdir(inventoryDir);
  }
  let futureRelistDir = 'public/futureRelists/';
  if (!await fs.exists(futureRelistDir)) {
    await fs.mkdir(futureRelistDir)
  }
  Object.keys(MARKETS).forEach(async market => {
    const marketDir = futureRelistDir + market;
    if (!await fs.exists(marketDir)) {
      await fs.mkdir(marketDir)
    }
  })
}

const cacheProxies = () => {
  ['US', 'CA', 'GB'].forEach(async (country) => {
    const proxies = [];
    const proxiesStr = await fs.readFile(`${country}-proxies.txt`, 'utf-8');
    proxiesStr.split(/\r?\n/).forEach((line) => {
      proxies.push(line);
    });
    await utils.redis.set(`proxies:${country}`, proxiesStr);
  })
}

/* ====================== Rest APIs ======================== */
app.post('/userRegister', authenticateWhiteListedIPs, (req, res) => { restAPIs.userRegister(req, res); });
app.post('/fillProxies', (req, res) => { restAPIs.fillProxies(req, res); });
app.get('/getUserDetails', (req, res) => { restAPIs.getUserDetails(req, res); });
app.post('/updateUserCountryAndCity', (req, res) => { restAPIs.updateUserCountryAndCity(req, res) });
app.delete('/disconnectPoshmark', (req, res) => { restAPIs.disconnectPoshmark(req, res); });
app.delete('/disconnectMercari', (req, res) => { restAPIs.disconnectMercari(req, res); });
app.delete('/disconnectDepop', (req, res) => { restAPIs.disconnectDepop(req, res) });
app.delete('/disconnectEbay', (req, res) => { restAPIs.disconnectEbay(req, res) });
app.delete('/disconnectKidizen', (req, res) => { restAPIs.disconnectKidizen(req, res) });
app.delete('/disconnectGrailed', (req, res) => { restAPIs.disconnectGrailed(req, res) });
app.delete('/disconnectVinted', (req, res) => { restAPIs.disconnectVinted(req, res) });
app.delete('/disconnectEtsy', (req, res) => { restAPIs.disconnectEtsy(req, res) });
app.delete('/disconnectShopify', (req, res) => { restAPIs.disconnectShopify(req, res) });
app.delete('/disconnectWhatnot', (req, res) => { restAPIs.disconnectWhatnot(req, res) });
app.delete('/disconnectVendoo', (req, res) => { restAPIs.disconnectVendoo(req, res) });
app.post('/saveInventory', (req, res) => { restAPIs.saveInventory(req, res); });
app.post('/savePoshmarkInventory', (req, res) => { restAPIs.savePoshmarkInventory_api(req, res); });
app.post('/saveMercariInventory', (req, res) => { restAPIs.saveMercariInventory_api(req, res); });
app.post('/saveDepopInventory', (req, res) => { restAPIs.saveDepopInventory_api(req, res) });
app.post('/saveEbayInventory', (req, res) => { restAPIs.saveEbayInventory_api(req, res); });
app.post('/saveKidizenInventory', (req, res) => { restAPIs.saveKidizenInventory_api(req, res); });
app.post('/saveGrailedInventory', (req, res) => { restAPIs.saveGrailedInventory_api(req, res); });
app.post('/saveVintedInventory', (req, res) => { restAPIs.saveVintedInventory_api(req, res); });
app.post('/saveEtsyInventory', (req, res) => { restAPIs.saveEtsyInventory_api(req, res); });
app.post('/saveShopifyInventory', (req, res) => { restAPIs.saveShopifyInventory_api(req, res); });
app.post('/saveWhatnotInventory', (req, res) => { restAPIs.saveWhatnotInventory_api(req, res) });
app.get('/loadMarketInventory', (req, res) => { restAPIs.loadMarketInventory_api(req, res); });
app.delete('/deleteMarketInventory', (req, res) => { restAPIs.deleteMarketInventory(req, res); });
app.get('/findDuplicateItem', (req, res) => { restAPIs.findDuplicateItem(req, res); });
app.get('/getMarketInfoForView', (req, res) => { restAPIs.getMarketInfoForView(req, res); });
app.get('/getDelistInfoForView', (req, res) => { restAPIs.getDelistInfoForView(req, res); });
app.get('/getDelistScheduleInfo', (req, res) => { restAPIs.getDelistScheduleInfo(req, res); });
app.delete('/deleteInventory', (req, res) => { restAPIs.deleteInventory(req, res); });
app.delete('/bulkDeleteInventory', (req, res) => { restAPIs.bulkDeleteMarketInventory(req, res); });
app.post('/downloadAssets', (req, res) => { restAPIs.downloadAssets(req, res); });
app.post('/uploadAssetsToS3', (req, res) => { restAPIs.uploadAssetsToS3(req, res); });
app.post('/saveImportedListing', (req, res) => { restAPIs.saveImportedListing_api(req, res); });
app.post('/tagActiveListing', (req, res) => { restAPIs.tagActiveListing(req, res); });
app.post('/removeActiveTag', (req, res) => { restAPIs.removeActiveTag(req, res); });
app.get('/getInventories', (req, res) => { restAPIs.getInventories(req, res); });
// Specify timeout for getInvalidInventories endpoint because this route may call multiple marketplaces.
app.use('/getInvalidInventories', (req, res, next) => {
  req.setTimeout(10 * 60 * 1000); // 10 minutes
  res.setTimeout(10 * 60 * 1000); // 10 minutes
  next();
});
app.get('/getInvalidInventories', (req, res) => { restAPIs.getInvalidInventories(req, res); });
app.post('/startGetInvalidInventories', (req, res) => { restAPIs.startGetInvalidInventoriesJob(req, res); });
app.get('/getInvalidInventoriesJobStatus', (req, res) => { restAPIs.getInvalidInventoriesJobStatus(req, res); });
app.get('/getLikesInventories', (req, res) => { restAPIs.getLikesInventories(req, res); });
app.get('/getInventoryItemById', (req, res) => { restAPIs.getInventoryItemById(req, res); });
app.post('/markInventoryAsSold', (req, res) => { restAPIs.markInventoryAsSold(req, res); });
app.post('/markInventoryAsActive', (req, res) => { restAPIs.markInventoryAsActive(req, res); });
app.post('/copyInventoryItem', (req, res) => { restAPIs.copyInventoryItem(req, res); });
app.post('/updateInventoryAsActive', (req, res) => { restAPIs.updateInventoryAsActive(req, res); });
app.post('/updateUserProfile', (req, res) => { restAPIs.updateUserProfile(req, res); });
app.post('/uploadUserImage', (req, res) => { restAPIs.uploadUserImage(req, res); });
app.get('/getActiveListings', (req, res) => { restAPIs.getActiveListings(req, res); });
app.get('/getStatistics', (req, res) => { restAPIs.getStatistics(req, res); });
app.get('/getStatisticsForGraph', (req, res) => { restAPIs.getStatisticsForGraph(req, res); });
app.get('/getStatisticsForPieGraph', (req, res) => { restAPIs.getStatisticsForPieGraph(req, res); });
app.get('/getAnalytics', (req, res) => { restAPIs.getAnalytics(req, res); });
app.get('/getTopCategories', (req, res) => { restAPIs.getTopCategories(req, res) });
app.post('/createSubscription', (req, res) => { restAPIs.createSubscription(req, res); })
app.post('/updateSubscription', (req, res) => { restAPIs.updateSubscription(req, res); })
app.get('/getCouponDetails', (req, res) => { restAPIs.getCouponDetails(req, res); });
app.post('/applyCoupon', (req, res) => { restAPIs.applyCoupon(req, res) });
app.delete('/deleteAccount', authenticateWhiteListedIPs, (req, res) => { restAPIs.deleteAccount(req, res); })
app.post('/updatePoshmarkItemId', authenticateWhiteListedIPs, (req, res) => { restAPIs.updatePoshmarkItemId(req, res) });
app.post('/updateFCMToken', (req, res) => { restAPIs.updateFCMToken(req, res) });
app.get('/getNotifications', (req, res) => { restAPIs.getNotifications(req, res) });
app.post('/updateLastSeenNotificationId', (req, res) => { restAPIs.updateLastSeenNotificationId(req, res) });
app.get('/getUnreadAlertCount', (req, res) => { restAPIs.getUnreadAlertCount(req, res) });
app.get('/getTotalSubscriptionAmount', (req, res) => { restAPIs.getTotalSubscriptionAmount(req, res) });
app.get('/checkPublishAvailability', (req, res) => { restAPIs.checkPublishAvailability(req, res) });
app.get('/getWithdrawalStatus', (req, res) => { restAPIs.getWithdrawalStatus(req, res) });
app.get('/getPMDelistStatus', (req, res) => { restAPIs.getPMDelistStatus(req, res) });
app.post('/requestWithdrawal', (req, res) => { restAPIs.requestWithdrawal(req, res) });
app.post('/resetCredits', (req, res) => { restAPIs.resetCredits(req, res) });

// Specify timeout for scanAllclosets endpoint
app.use('/scanAllClosets', (req, res, next) => {
  req.setTimeout(300000); // 5 minutes
  res.setTimeout(300000); // 5 minutes
  next();
});
app.post('/scanAllClosets', (req, res) => { restAPIs.scanAllClosets_api(req, res) });
app.post('/importUniversalItem', (req, res) => { restAPIs.importUniversalItem(req, res) });

const activeImportProcesses = new Map(); // Track active import processes
const cancelledProcesses = new Set();   // Track cancelled processes to prevent duplicate messages

// Specify timeout for importUniversal endpoint to handle large payloads
app.use('/importUniversal', (req, res, next) => {
  req.setTimeout(300000); // 5 minutes for large payloads
  res.setTimeout(300000); // 5 minutes for large payloads
  next();
});

app.post('/importUniversal', async (req, res) => {
  // Log payload size for debugging
  const contentLength = req.headers['content-length'];
  if (contentLength) {
    const sizeInMB = (parseInt(contentLength) / (1024 * 1024)).toFixed(2);
    console.log(`ImportUniversal request payload size: ${sizeInMB}MB`);
  }
  
  // Handle payload size errors
  if (contentLength && parseInt(contentLength) > 200 * 1024 * 1024) {
    console.log(`Payload too large: ${(parseInt(contentLength) / (1024 * 1024)).toFixed(2)}MB exceeds 200MB limit`);
    return res.status(413).json({ 
      success: false, 
      message: "Payload too large. Maximum size allowed is 200MB." 
    });
  }

  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'items']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  try {
    const { userId, items } = req.body;

    if (activeImportProcesses.get(userId)) {
      return res.status(400).json({ success: false, message: "Another import process is already running. Please wait for it to complete." });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "Items array is required and must not be empty" });
    }

    const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId; ///  the userId field could be either user id, or socket instance
    if (!!socket) {
      socket.emit('importUniversalProgress', {
        imported: 0, 
        failed: 0, 
        total: items.length, 
        status: `Starting universal import process for ${items.length} items.`
      });
    }

    // Create temporary file to avoid ENAMETOOLONG error with large data
    const tempFile = path.join(os.tmpdir(), `import_data_${userId}.json`);
    await fs.writeFile(tempFile, JSON.stringify({userId, items}));
    
    const child = spawn('node', [
      path.join(__dirname, '/rest_apis/processImportUniversal.js'), 
      tempFile
    ]);
    
    const processId = userId;
    activeImportProcesses.set(processId, {
      process: child,
      userId: userId,
      startTime: new Date(),
      totalItems: items.length
    });
    
    child.stdout.on('data', (data) => {
      try {
        const progressArray = utils.parseProgressData(data);
        for (const progress of progressArray) {
        if (progress) {
          const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId; ///  the userId field could be either user id, or socket instance
          if (!!socket) {
            socket.emit('importUniversalProgress', progress);
            }
          }
        }
      } catch (e) {
        console.error('Error parsing progress data:', e);
      }
    });

    child.on('close', (code) => {
      console.log(`Universal import process exited with code ${code}`);
      
      // Only emit message if process wasn't cancelled externally
      if (!cancelledProcesses.has(processId)) {
        const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId; ///  the userId field could be either user id, or socket instance
        if (!!socket) { 
          socket.emit('importUniversalProgress', {
            imported: 0, 
            failed: 0, 
            total: items.length, 
            status: code === 0 ? 'Universal import completed.' : 'An error occured while importing an item.',
            action: code === 0 ? 'complete' : 'error'
          });
        }
      }
      // Clean up process tracking and cancellation tracking
      activeImportProcesses.delete(processId);
      cancelledProcesses.delete(processId);
      // Remove temporary file
      fs.remove(tempFile).catch(err => console.error('Error removing temp file:', err));
    });

    child.on('error', (error) => {
      console.error('Failed to start universal import process:', error);
      const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId; ///  the userId field could be either user id, or socket instance
      if (!!socket) {
        socket.emit('importUniversalProgress', {
          imported: 0, 
          failed: 0, 
          total: items.length, 
          status: `Failed to start universal import process: ${error.message}`,
          action: 'error'
        });
      }
      
      // Clean up process tracking and up temporary file
      activeImportProcesses.delete(processId);
      fs.remove(tempFile).catch(err => console.error('Error removing temp file:', err));
    });

    return res.status(200).json({ 
      success: true, 
      message: "Universal import process started", 
      totalItems: items.length 
    });
    
  } catch (e) {
    console.error("Universal import error:", e.message);
    return res.status(400).json({ success: false, message: e.message });
  }
});

app.post('/cancelImportUniversal', async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  try {
    const { userId } = req.body;
    const processId = userId;
    const activeProcess = activeImportProcesses.get(processId);
    
    if (!activeProcess) {
      return res.status(400).json({ 
        success: false, 
        message: "No active import process found for this user." 
      });
    }
    
    // Mark process as cancelled to prevent duplicate messages
    cancelledProcesses.add(processId);
    activeProcess.process.kill('SIGTERM'); // Kill the child process
    activeImportProcesses.delete(processId);
    
    return res.status(200).json({ 
      success: true, 
      message: "Import process cancelled successfully." 
    });
    
  } catch (e) {
    console.error("Cancel import error:", e.message);
    return res.status(400).json({ success: false, message: e.message });
  }
});

app.use('/importListing', (req, res, next) => {
  req.setTimeout(300000); // 5 minutes for large payloads
  res.setTimeout(300000); // 5 minutes for large payloads
  next();
});

app.post('/importListing', async (req, res) => {

  const contentLength = req.headers['content-length'];
  if (contentLength) {
    const sizeInMB = (parseInt(contentLength) / (1024 * 1024)).toFixed(2);
    console.log(`ImportListing request payload size: ${sizeInMB}MB`);
  }
  
  if (contentLength && parseInt(contentLength) > 200 * 1024 * 1024) {
    console.log(`Payload too large: ${(parseInt(contentLength) / (1024 * 1024)).toFixed(2)}MB exceeds 200MB limit`);
    return res.status(413).json({ 
      success: false, 
      message: "Payload too large. Maximum size allowed is 200MB." 
    });
  }

  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'importFrom', 'marketUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  try {
    const { userId, items = [], importFrom, marketUserId, mode, importAll } = req.body;

    if (activeImportProcesses.get(userId)) {
      return res.status(400).json({ success: false, message: "Another import process is already running. Please wait for it to complete." });
    }

    if ((!items || !Array.isArray(items) || items.length === 0) && !importAll) {
      return res.status(400).json({ success: false, message: "items array is required and must not be empty" });
    }

    if (!importFrom || !marketUserId) {
      return res.status(400).json({ success: false, message: "importFrom and marketUserId are required" });
    }

    // Create temporary file to avoid ENAMETOOLONG error with large data
    const tempFile = path.join(os.tmpdir(), `import_listing_${userId}.json`);
    await fs.writeFile(tempFile, JSON.stringify({
      userId, 
      items, 
      importFrom, 
      marketUserId, 
      mode: mode || "active",
      importAll: importAll || false
    }));
    
    const child = spawn('node', [
      path.join(__dirname, '/rest_apis/processImportListing.js'), 
      tempFile
    ]);
    
    const processId = userId;
    activeImportProcesses.set(processId, {
      process: child,
      userId: userId,
      startTime: new Date(),
      totalItems: items.length
    });
    
    child.stdout.on('data', (data) => {
      try {
        const progressArray = utils.parseProgressData(data);
        for (const progress of progressArray) {
        if (progress) {
          const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId;
          if (!!socket) {
            socket.emit('importListingProgress', progress);
            }
          }
        }
      } catch (e) {
        console.error('Error parsing progress data:', e);
      }
    });

    child.on('close', (code) => {
      // Only emit message if process wasn't cancelled externally or if it completed successfully
      if (!cancelledProcesses.has(processId) && code !== 0) {
        const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId;
        if (!!socket) { 
          socket.emit('importListingProgress', {
            imported: 0, 
            failed: 0, 
            total: items.length, 
            status: 'An error occurred while importing listings.',
            action: 'error'
          });
        }
      }
      
      // Clean up process tracking and cancellation tracking
      activeImportProcesses.delete(processId);
      cancelledProcesses.delete(processId);
      
      // Clean up temporary file
      fs.remove(tempFile).catch(err => console.error('Error removing temp file:', err));
    });

    child.on('error', (error) => {
      console.error('ImportListing process error:', error);
      const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId;
      if (!!socket) {
        socket.emit('importListingProgress', {
          imported: 0, 
          failed: 0, 
          total: items.length, 
          status: `Failed to start listing import process: ${error.message}`,
          action: 'error'
        });
      }
      
      // Clean up process tracking and temporary file
      activeImportProcesses.delete(processId);
      fs.remove(tempFile).catch(err => console.error('Error removing temp file:', err));
    });

    return res.status(200).json({ 
      success: true, 
      message: "Listing import process started", 
      totalItems: items.length 
    });

  } catch (error) {
    console.error('ImportListing error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/undeleteS3Images', async (req, res) => {
  const { userId } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, message: "User id is required field" })
  }
  let sql = 'SELECT id AS invenId FROM inventory WHERE userId=?';
  const [inventoryIds] = await promisePool.query(sql, [userId]);
  const { exec } = require("child_process");
  Bluebird.map(inventoryIds, async ({ invenId }) => {
    const query = "sh undelete.sh crosslisting214541-dev " + 'public/' + process.env.SERVER_ID + "/prod/inventory/" + invenId + "/"
    await new Promise((resolve) => {
      exec(query, () => {
        return resolve();
      })
    })
  }, { concurrency: 5 }).then(() => {
    sql = 'UPDATE users SET imageRecovered=1 WHERE id=?'
    pool.query(sql, [userId]);
    console.error("[Attention] Recovering images for user ", userId, "Done!!!")
  });

  return res.json({ success: true });
});

app.get('/getS3PublicUrl', (req, res) => { restAPIs.getS3PublicUrl(req, res) });
app.get('/getTodaySales', (req, res) => { restAPIs.getTodaySales(req, res) });
app.get('/getListedMarkets', (req, res) => { restAPIs.getListedMarkets(req, res) });
app.post('/updateRelistingSetting', (req, res) => { restAPIs.updateRelistingSetting(req, res) });
app.get('/getRelistingSetting', (req, res) => { restAPIs.getRelistingSetting(req, res) });
app.get('/getRelistingLogs', (req, res) => { restAPIs.getRelistingLogs(req, res) });
app.get('/getFutureRelistings', (req, res) => { restAPIs.getFutureRelistings(req, res) });
app.get('/isSubscriber', (req, res) => { restAPIs.isSubscriber(req, res) });
app.post('/sendFCM', authenticateWhiteListedIPs, (req, res) => { restAPIs.sendFCM(req, res) });
app.post('/updateMercariItemIds', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateMercariItemIds(req, res) });
app.post('/updateDepopItemIds', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateDepopItemIds(req, res) });
app.post('/updateEbayItemIds', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateEbayItemIds(req, res) });
app.post('/updateKidizenItemIds', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateKidizenItemIds(req, res) });
app.post('/updateGrailedItemIds', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateGrailedItemIds(req, res) });
app.post('/updateVintedItemIds', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateVintedItemIds(req, res) });
app.post('/updateEtsyItemIds', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateEtsyItemIds(req, res) });
app.delete('/deleteInventoryAssetDir', (req, res) => { restAPIs.deleteInventoryAssetDir(req, res) });
app.get('/getServerUserCount', (req, res) => { restAPIs.getServerUserCount(req, res) });
app.get('/getPoshmarkAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getPoshmarkAccount(userId) }) 
});
app.get('/getMercariAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getMercariAccount(userId) }) 
});
app.get('/getDepopAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getDepopAccount(userId) }) 
});
app.get('/getEbayAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getEbayAccount(userId) }) 
});
app.get('/getKidizenAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getKidizenAccount(userId) }) 
});
app.get('/getGrailedAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getGrailedAccount(userId) }) 
});
app.get('/getVintedAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getVintedAccount(userId) }) 
});
app.get('/getEtsyAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getEtsyAccount(userId) }) 
});
app.get('/getShopifyAccount', authenticateWhiteListedIPs, async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getShopifyAccount(userId) }) 
});
app.get('/getWhatnotAccount', authenticateWhiteListedIPs, async (req, res) => {
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getWhatnotAccount(userId) })
})
app.get('/getAllAccounts', async (req, res) => { 
  let userId = req.query.userId;
  if (!userId && req.query.email) {
    userId = await utils.getUserIdFromEmail(req.query.email);
  }
  res.json({ success: true, data: await restAPIs.getAllAccounts(userId) }) 
});
app.get('/getIsSubscriberOrTrial', (req, res) => { restAPIs.getIsSubscriberOrTrial(req, res) });
app.post('/updateStripeCustomerId', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateStripeCustomerId(req, res) });
app.post('/addPublishLog', (req, res) => { restAPIs.addPublishLog(req, res) });
app.get('/getPublishLogs', (req, res) => { restAPIs.getPublishLogs(req, res) });
app.post('/updatePublishLog', (req, res) => { restAPIs.updatePublishLog(req, res) });
app.post('/fillProxyRackPorts', (req, res) => { restAPIs.fillProxyRackPorts(req, res) });
app.get('/getDepopRefresherOptions', (req, res) => { return res.status(400).json({ success: false, message: "The Depop is temporarily not available. Please check it again later." }); });
app.post('/saveDepopRefresherOptions', (req, res) => { return res.status(400).json({ success: false, message: "The Depop is temporarily not available. Please check it again later." }); });
app.post('/updateReferralCode', (req, res) => { restAPIs.updateReferralCode(req, res) });
app.post('/addAffLinkClicks', (req, res) => { restAPIs.addAffLinkClicks(req, res) });
app.get('/getErrorItems', (req, res) => { restAPIs.getErrorItems(req, res); });
app.get('/getSalesAnalytics', (req, res) => { restAPIs.getSalesAnalytics(req, res); });
app.get('/getSalesAnalyticsByPeriod', (req, res) => { restAPIs.getSalesAnalyticsByPeriod(req, res); });
app.post('/addCreditsFromTrial', (req, res) => { restAPIs.addCreditsFromTrial(req, res) });
app.post('/addCreditsFromPaid', (req ,res) => { restAPIs.addCreditsFromPaid(req, res) });
app.get('/getCommissionRate', (req, res) => { restAPIs.getCommissionRate(req, res) });
app.get('/isUsedFirstCommission', (req, res) => { restAPIs.isUsedFirstCommission(req, res) });
app.post('/updateUsedFirstCommission', (req, res) => { restAPIs.updateUsedFirstCommission(req, res) });
app.get('/getAffiliateTypeAndRate', (req, res) => { restAPIs.getAffiliateTypeAndRate(req, res) });
app.post('/updateCurPackageName', (req, res) => { restAPIs.updateCurPackageName(req, res) });
app.put('/linkedPoshAcc', authenticateWhiteListedIPs, (req, res) => { restAPIs.linkedPoshAcc(req, res) });
app.get('/getAffiliatesData', (req, res) => { restAPIs.getAffiliatesData(req, res) });
app.post('/addOldPSKSubscription', (req, res) => { restAPIs.addOldPSKSubscription(req, res) })
app.get('/getUnreadAlerts', (req, res) => { restAPIs.getUnreadAlerts(req, res) })
app.post('/updateUnreadAlerts', (req, res) => { restAPIs.updateUnreadAlerts(req, res) });
app.post('/addVintedAccount', (req, res) => { restAPIs.addVintedAccount(req, res) });
app.get('/getCurrencyRate', (req, res) => {restAPIs.getCurrencyRate(req, res); });
app.get('/getCurrencyConvertRates', (req, res) => {restAPIs.getCurrencyConvertRates(req, res); });
app.get('/getExistingItemIds', (req, res) => {restAPIs.getExistingItemIds(req, res); });
app.get('/getLatestUserAgent', (req, res) => { restAPIs.getLatestUserAgent(req, res) })
app.get('/getDepopUserAgent', (req, res) => { restAPIs.getDepopUserAgent(req, res) })
app.get('/getActiveMarketUserIds', (req, res) => { restAPIs.getActiveMarketUserIds(req, res) });
app.get('/getShopifyAccountDetails', (req, res) => { restAPIs.getShopifyAccountDetails(req, res) });
app.get('/checkShopifyAvailability', (req, res) => { 
  let isEnabled = false;
  if (process.env.SERVER_ID === 0) {
    isEnabled = true;
  } else {
    isEnabled = false;
  }
  res.json({ success: true, data: isEnabled })
})
app.post('/uploadImagesForSmartFilling', (req, res) => { restAPIs.uploadImagesForSmartFilling(req, res) })
app.delete('/deleteImagesForSmartFilling', (req, res) => { restAPIs.deleteImagesForSmartFilling(req, res) })
app.get('/getCurAutomatingActivity', (req, res) => { restAPIs.getCurAutomatingActivity(req, res) });
app.post('/updateLocalTimezone', (req, res) => { restAPIs.updateLocalTimezone(req, res) })
app.get('/getStatusMarketAutomation', (req, res) => { restAPIs.getStatusMarketAutomation(req, res) });
app.post('/updateStatusMarketAutomation', (req, res) => { restAPIs.updateStatusMarketAutomation(req, res) });

/* ====================== Merge APIs ======================== */
app.post('/merge/unsubscribe', (req, res) => { restAPIs.unsubscribe_merge(req, res) });
app.get('/merge/getStripeSubscription', (req, res) => { restAPIs.getStripeSubscription_merge(req, res) });

/* ====================== Poshmark APIs ======================== */
app.post('/loginPoshmark', connectLimiter, (req, res) => { poshmarkAPIs.loginPoshmark_api(req, res); });
app.get('/getPoshmarkClosets', (req, res) => { poshmarkAPIs.getPoshmarkClosets_api(req, res); });
app.get('/getPoshmarkItemDetails', (req, res) => { poshmarkAPIs.getPoshmarkItemDetails_api(req, res); });
app.get('/getPoshmarkCatalogV2', (req, res) => { poshmarkAPIs.getPoshmarkCatalogV2_api(req, res); });
app.get('/getPoshmarkCatalogDisplay', (req ,res) => { poshmarkAPIs.getPoshmarkCatalogDisplay_api(req, res) });
app.get('/getPoshmarkBrandSuggest', (req ,res) => { poshmarkAPIs.getPoshmarkBrandSuggest(req, res) });
app.post('/createPoshmarkListingDraft', (req, res) => { poshmarkAPIs.createPoshmarkListingDraft_api(req, res); });
app.post('/editPoshmarkListing', (req, res) => { poshmarkAPIs.editPoshmarkListing_api(req, res); });
app.get('/getPoshmarkDiscount', (req, res) => { poshmarkAPIs.getPoshmarkDiscount(req, res); });
app.get('/getPoshmarkSellerEarnings', (req, res) => { poshmarkAPIs.getPoshmarkSellerEarnings_api(req, res); });
app.post('/publishOnPoshmark', (req, res) => { poshmarkAPIs.publishOnPoshmark_api(req, res); });
app.post('/delistOnPoshmark', (req, res) => { poshmarkAPIs.delistOnPoshmark(req, res); });
app.get('/getValidPoshmarkItemLink', (req, res) => { poshmarkAPIs.getValidPoshmarkItemLink(req, res) });
app.post('/sendPoshmarkVerifyCode', (req, res) => { poshmarkAPIs.sendPoshmarkVerifyCode(req, res); });
app.get('/getExportPoshInfo', authenticateWhiteListedIPs, (req, res) => { poshmarkAPIs.getExportPoshInfo(req, res); });
app.post('/importPoshmarkAccountFromPSK', (req, res) => { poshmarkAPIs.importPoshmarkAccountFromPSK(req, res); });

/* ====================== Mercari APIs ======================== */
app.post('/loginMercari', connectLimiter, (req, res) => { mercariAPIs.loginMercari_api(req, res); });
app.post('/sendMercariSMSCode', (req, res) => { mercariAPIs.sendMercariSMSCode(req, res); });
app.post('/sendMercariVerifyCode', (req, res) => { mercariAPIs.sendMercariVerifyCode(req, res); });
app.post('/resendMercariSMSCode', (req, res) => { mercariAPIs.resendMercariSMSCode(req, res); });
app.get('/getMercariClosets', (req, res) => { mercariAPIs.getMercariClosets(req, res); });
app.get('/getMercariItemDetails', (req, res) => { mercariAPIs.getMercariItemDetails_api(req, res); });
app.get('/getMercariDeliveryAddresses', (req, res) => { mercariAPIs.getMercariDeliveryAddresses(req, res); });
app.get('/getMercariSellQuery', (req, res) => { mercariAPIs.getMercariSellQuery(req, res); });
app.get('/getMercariFloorPriceSuggestion', (req, res) => { mercariAPIs.getMercariFloorPriceSuggestion(req, res); });
app.get('/getMercariLocalAvailablePartner', (req, res) => { mercariAPIs.getMercariLocalAvailablePartner(req, res); });
app.post('/loadMercariNextCustomItemFields', (req, res) => { mercariAPIs.loadMercariNextCustomItemFields(req, res); });
app.post('/publishOnMercari', (req, res) => { mercariAPIs.publishOnMercari_api(req, res); });
app.post('/delistOnMercari', (req, res) => { mercariAPIs.delistOnMercari(req, res); });
app.get('/getMercariShippingLabels', (req, res) => { mercariAPIs.getMercariShippingLabels_api(req, res) });
app.get('/getMercariSizes', (req, res) => { mercariAPIs.getMercariSizes(req, res) });
app.get('/getMercariCategories', (req, res) => { mercariAPIs.getMercariCategories(req, res) });
app.post('/importMercariFromPauseAccount', (req, res) => { mercariAPIs.importMercariFromPauseAccount(req, res); });

/* ====================== Depop APIs ======================== */
app.post('/loginDepop', connectLimiter, (req, res) => { depopAPIs.loginDepop_api(req, res) });
app.post('/resendDepopSMSCode', (req, res) => { depopAPIs.resendDepopSMSCode(req, res) });
app.post('/sendDepopVerifyCode', (req, res) => { depopAPIs.sendDepopVerifyCode(req, res) });
app.get('/getDepopLoginToken', (req, res) => { depopAPIs.getDepopLoginToken_api(req, res) });
app.get('/getDepopSellingItems', (req, res) => { depopAPIs.getDepopSellingItems(req, res) })
app.get('/getDepopItemDetails', (req, res) => { depopAPIs.getDepopItemDetails_api(req, res) });
app.get('/getDepopProductAttributes', (req, res) => { depopAPIs.getDepopProductAttributes_api(req, res) });
app.get('/getDepopCategories', (req, res) => { depopAPIs.getDepopCategories_api(req, res) });
app.post('/publishOnDepop', (req, res) => { depopAPIs.publishOnDepop_api(req, res) });
app.get('/getDepopAddressProviders', (req, res) => { depopAPIs.getDepopAddressProviders(req, res) });
app.get('/getDepopParcelSizes', (req, res) => { depopAPIs.getDepopParcelSizes(req, res) });
app.post('/delistOnDepop', (req, res) => { depopAPIs.delistOnDepop_api(req, res) });
app.post('/delistOnDepopWithItemId', (req, res) => { depopAPIs.delistOnDepopWithItemId_api(req, res) });
app.post('/depopUserCheckin', (req, res) => { depopAPIs.depopUserCheckin_api(req, res) })
app.post('/isDepopAccountExist', (req, res) => { depopAPIs.isDepopAccountExist(req, res) });
app.post('/updateDepopDetails', (req, res) => { depopAPIs.updateDepopDetails(req, res) });
app.get('/getValidDepopItemLink', (req, res) => { depopAPIs.getValidDepopItemLink(req, res) });
app.get('/getDepopProductIdFromSlug', (req, res) => { depopAPIs.getDepopProductIdFromSlug(req, res) });
app.get('/checkDepopClosetDuplicates', (req, res) => { depopAPIs.checkDepopClosetDuplicates(req, res) });
app.post('/importDepopFromPauseAccount', (req, res) => { depopAPIs.importDepopFromPauseAccount(req, res); });
app.post('/updateAllDepopProfileImages', (req, res) => { depopAPIs.updateAllDepopProfileImages(req, res) });

/* ====================== eBay APIs ======================== */
app.get('/getEbayLoginUrl', connectLimiter, (req, res) => { ebayAPIs.getEbayLoginUrl(req, res) });
app.get('/ebayAccepted', (req, res) => { ebayAPIs.ebayAccepted(req, res) });
app.get('/ebayDeclined', (req, res) => { ebayAPIs.ebayDeclined(req, res) });
app.get('/getEbayAccountDetails', (req, res) => { ebayAPIs.getEbayAccountDetails(req, res) });
app.get('/getEbayAccountStoreUrl', (req, res) => { ebayAPIs.getEbayAccountStoreUrl(req, res) });
app.get('/getEbayClosets', (req, res) => { ebayAPIs.getEbayClosets(req, res) });
app.get('/getEbayItemDetails', (req, res) => { ebayAPIs.getEbayItemDetails_api(req, res) });
app.get('/getEbayCategories', (req, res) => { ebayAPIs.getEbayCategories(req, res) });
app.get('/getEbayCategoryName', (req, res) => { ebayAPIs.getEbayCategoryName(req, res) });
app.get('/getEbayCategorySuggestion', (req, res) => { ebayAPIs.getEbayCategorySuggestion(req, res) });
app.get('/getItemAspectsForCategory', (req, res) => { ebayAPIs.getItemAspectsForCategory_api(req, res) });
app.get('/getEbayCategoryConditions', (req, res) => { ebayAPIs.getEbayCategoryConditions_api(req, res) });
app.get('/getEbayShippingPolicies', (req, res) => { ebayAPIs.getEbayShippingPolicies(req, res) });
app.get('/getEbayPaymentPolicies', (req, res) => { ebayAPIs.getEbayPaymentPolicies(req, res) });
app.get('/getEbayReturnPolicies', (req, res) => { ebayAPIs.getEbayReturnPolicies(req, res) });
app.get('/getEbayInventoryLocations', (req, res) => { ebayAPIs.getEbayInventoryLocations(req, res) });
app.get('/getEbayShippingServiceDetails', (req, res) => { ebayAPIs.getEbayShippingServiceDetails(req, res) })
app.post('/publishOnEbay', (req, res) => { ebayAPIs.publishOnEbay_api(req, res) });
app.delete('/delistOnEbay', (req, res) => { ebayAPIs.delistOnEbay_api(req, res) });
app.post('/generateEbayAccessToken', async (req, res) => {
  const { ebayUserId } = req.body;
  try {
    const accessToken = await ebayAPIs.generateEbayAccessToken(ebayUserId);
    res.json({ success: true, accessToken });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});
app.get('/getValidEbayItemLink', (req, res) => { ebayAPIs.getValidEbayItemLink(req, res) });
app.get('/getEbayLinkedAccounts', (req, res) => { ebayAPIs.getEbayLinkedAccounts(req, res) });
app.post('/updateSelectedEbay', (req, res) => { ebayAPIs.updateSelectedEbay(req, res) });
app.post('/updateEbayOTLItems', (req, res) => { ebayAPIs.updateEbayOTLItems_api(req, res) })
app.post('/importEbayFromPauseAccount', (req, res) => { ebayAPIs.importEbayFromPauseAccount(req, res); });

/* ====================== Kidizen APIs ======================== */
app.post('/loginKidizen', connectLimiter, (req, res) => { kidizenAPIs.loginKidizen_api(req, res); });
app.post('/sendKidizenVerifyCode', (req, res) => { kidizenAPIs.sendKidizenVerifyCode(req, res); });
app.get('/getKidizenClosets', (req, res) => { kidizenAPIs.getKidizenClosets(req, res); });
app.get('/getKidizenItemDetails', (req, res) => { kidizenAPIs.getKidizenItemDetails_api(req, res); });
app.get('/getKidizenCategories', (req, res) => { kidizenAPIs.getKidizenCategories_api(req, res); });
app.get('/getKidizenConditions', (req, res) => { kidizenAPIs.getKidizenConditions(req, res); });
app.get('/getKidizenEarnings', (req, res) => { kidizenAPIs.getKidizenEarnings_api(req, res); });
app.post('/publishOnKidizen', (req, res) => { kidizenAPIs.publishOnKidizen_api(req, res); });
app.post('/delistOnKidizen', (req, res) => { kidizenAPIs.delistOnKidizen(req, res); });

/* ====================== Grailed APIs ======================== */
app.post('/loginGrailed', connectLimiter, (req, res) => { grailedAPIs.loginGrailed_api(req, res); });
app.get('/getGrailedClosets', (req, res) => { grailedAPIs.getGrailedClosets_api(req, res); });
app.get('/getGrailedCategories', (req, res) => { grailedAPIs.getGrailedCategories_api(req, res); });
app.get('/getGrailedBrands', (req, res) => { grailedAPIs.getGrailedBrands(req, res); });
app.get('/getGrailedColors', (req, res) => { grailedAPIs.getGrailedColors(req, res); });
app.get('/getGrailedConditions', (req, res) => { grailedAPIs.getGrailedConditions(req, res); });
app.get('/getGrailedCountries', (req, res) => { grailedAPIs.getGrailedCountries(req, res); });
app.get('/getGrailedMeasurements', (req, res) => { grailedAPIs.getGrailedMeasurements(req, res); });
app.get('/getGrailedPostalAddresses', (req, res) => { grailedAPIs.getGrailedPostalAddresses(req, res); });
app.get('/getGrailedShippingRegions', (req, res) => { grailedAPIs.getGrailedShippingRegions(req, res); });
app.get('/getGrailedShippingLabels', (req, res) => { grailedAPIs.getGrailedShippingLabels(req, res); });
app.get('/getGrailedItemDetails', (req, res) => { grailedAPIs.getGrailedItemDetails_api(req, res); });
app.get('/getGrailedExactSize', (req, res) => { grailedAPIs.getGrailedExactSize(req, res); });
app.post('/publishOnGrailed', (req, res) => { grailedAPIs.publishOnGrailed_api(req, res); });
app.post('/delistOnGrailed', (req, res) => { grailedAPIs.delistOnGrailed(req, res); });
app.post('/importGrailedFromPauseAccount', (req, res) => { grailedAPIs.importGrailedFromPauseAccount(req, res); });

/* ====================== Vinted APIs ======================== */
app.post('/loginVinted', connectLimiter, (req, res) => { vintedAPIs.loginVinted_api(req, res); });
app.post('/verifyVintedSMSCode', (req, res) => { vintedAPIs.verifyVintedSMSCode(req, res); });
app.post('/verifyVintedUser2FA', (req, res) => { vintedAPIs.verifyVintedUser2FA(req, res); });
app.get('/getVintedClosets', (req, res) => { vintedAPIs.getVintedClosets_api(req, res); });
app.get('/getVintedCategories', (req, res) => { vintedAPIs.getVintedCategories_api(req, res); });
app.get('/getVintedCategorySuggestion', (req, res) => { vintedAPIs.getVintedCategorySuggestion(req, res); });
app.get('/getVintedBrands', (req, res) => { vintedAPIs.getVintedBrands_api(req, res); });
app.get('/getVintedColors', (req, res) => { vintedAPIs.getVintedColors_api(req, res); });
app.get('/getVintedConditions', (req, res) => { vintedAPIs.getVintedConditions(req, res); });
app.post('/getVintedPackageSizes', (req, res) => { vintedAPIs.getVintedPackageSizes(req, res); });
app.get('/getVintedMaterials', (req, res) => { vintedAPIs.getVintedMaterials(req, res); });
app.get('/getVintedVideoGameRatings', (req, res) => { vintedAPIs.getVintedVideoGameRatings_api(req, res); });
app.get('/getVintedItemDetails', (req, res) => { vintedAPIs.getVintedItemDetails_api(req, res); });
app.get('/getVintedSizes', (req, res) => { vintedAPIs.getVintedSizes(req, res); });
app.post('/publishOnVinted', (req, res) => { vintedAPIs.publishOnVinted_api(req, res); });
app.post('/delistOnVinted', (req, res) => { vintedAPIs.delistOnVinted(req, res); });
app.get('/getVintedItemConfig', (req, res) => { vintedAPIs.getVintedItemConfig(req, res) });

/* ====================== Etsy APIs ======================== */
app.post('/loginEtsy', connectLimiter, (req, res) => { etsyAPIs.loginEtsy_api(req, res); });
app.post('/verifyEtsyCode', (req, res) => { etsyAPIs.verifyEtsyCode(req, res); });
app.post('/feedEtsyData', (req, res) => { etsyAPIs.feedEtsyData(req, res); });
app.get('/getEtsyClosets', (req, res) => { etsyAPIs.getEtsyClosets_api(req, res); });
app.get('/getEtsyCategories', (req, res) => { etsyAPIs.getEtsyCategories(req, res); });
app.get('/getEtsyItemMaker', (req, res) => { etsyAPIs.getEtsyItemMaker(req, res); });
app.get('/getEtsyItemUse', (req, res) => { etsyAPIs.getEtsyItemUse(req, res); });
app.get('/getEtsyItemMakeAt', (req, res) => { etsyAPIs.getEtsyItemMakeAt(req, res); });
app.get('/getEtsyRenewalOptions', (req, res) => { etsyAPIs.getEtsyRenewalOptions(req, res); });
app.get('/getEtsyTypeOptions', (req, res) => { etsyAPIs.getEtsyTypeOptions(req, res); });
app.get('/getEtsyProperties', (req, res) => { etsyAPIs.getEtsyProperties(req, res); });
app.get('/getEtsyShippingProfilesData', (req, res) => { etsyAPIs.getEtsyShippingProfilesData(req, res); });
app.get('/getEtsyGeoNameSuggest', (req, res) => { etsyAPIs.getEtsyGeoNameSuggest(req, res); });
app.get('/getEtsyPartnerQuestionData', (req, res) => { etsyAPIs.getEtsyPartnerQuestionData(req, res); });
app.get('/getEtsyItemDetails', (req, res) => { etsyAPIs.getEtsyItemDetails_api(req, res); });
app.get('/getEtsyItemTags', (req, res) => { etsyAPIs.getEtsyItemTags(req, res); });
app.get('/getEtsyMailClasses', (req, res) => { etsyAPIs.getEtsyMailClasses(req, res); });
app.post('/createEtsyProductionPartner', (req, res) => { etsyAPIs.createEtsyProductionPartner(req, res); });
app.post('/createEtsySection', (req, res) => { etsyAPIs.createEtsySection(req, res); });
app.get('/getEtsyShopSummary', (req, res) => { etsyAPIs.getEtsyShopSummary(req, res); });
app.get('/getEtsyShippingType', (req, res) => { etsyAPIs.getEtsyShippingType(req, res); });
app.get('/getEtsyCountries', (req, res) => { etsyAPIs.getEtsyCountries(req, res); });
app.get('/getEtsyShippingProcessingTime', (req, res) => { etsyAPIs.getEtsyShippingProcessingTime(req, res); });
app.get('/getEtsyFixedDeliveryServices', (req, res) => { etsyAPIs.getEtsyFixedDeliveryServices(req, res); });
app.get('/getEtsyUpgradesDeliveryServices', (req, res) => { etsyAPIs.getEtsyUpgradesDeliveryServices(req, res); });
app.post('/createEtsyReturnsPolicy', (req, res) => { etsyAPIs.createEtsyReturnsPolicy(req, res); });
app.get('/getEtsyReturnTimeFrame', (req, res) => { etsyAPIs.getEtsyReturnTimeFrame(req, res); });
app.post('/publishOnEtsy', (req, res) => { etsyAPIs.publishOnEtsy_api(req, res); });
app.post('/delistOnEtsy', (req, res) => { etsyAPIs.delistOnEtsy(req, res); });
app.post("/importEtsyFromPauseAccount", (req, res) => { etsyAPIs.importEtsyFromPauseAccount(req, res); });

/* ====================== Shopify APIs ======================== */
app.get('/getShopifyClosets', (req, res) => { shopifyAPIs.getShopifyClosets_api(req, res); });
app.get('/getShopifyCategories', (req, res) => { shopifyAPIs.getShopifyCategories(req, res); });
app.get('/getShopifyMetafieldDefinitions', (req, res) => { shopifyAPIs.getShopifyMetafieldDefinitions(req, res) });
app.get('/getShopifyMetaObjects', (req, res) => { shopifyAPIs.getShopifyMetaObjects(req, res) });
app.get('/getShopifyCollections', (req, res) => { shopifyAPIs.getShopifyCollections(req, res); });
app.get('/getShopifyVendors', (req, res) => { shopifyAPIs.getShopifyVendors(req, res); });
app.get('/getShopifyWeightUnits', (req, res) => { shopifyAPIs.getShopifyWeightUnits(req, res); });
app.get('/getShopifyCountries', (req, res) => { shopifyAPIs.getShopifyCountries(req, res); });
app.get('/getShopifyHsCode', (req, res) => { shopifyAPIs.getShopifyHsCode(req, res); });
app.get('/getShopifyPublications', (req, res) => { shopifyAPIs.getShopifyPublications_api(req, res); });
app.post('/publishOnShopify', (req, res) => { shopifyAPIs.publishOnShopify_api(req, res); });
app.post('/delistOnShopify', (req, res) => { shopifyAPIs.delistOnShopify(req, res); });
app.get('/getShopifyItemDetails', (req, res) => { shopifyAPIs.getShopifyItemDetails_api(req, res); });
app.get('/loginShopify', (req, res) => { shopifyAPIs.loginShopify(req, res) })
app.get('/shopify/auth_callback', (req, res) => { shopifyAPIs.authCallback(req, res) })
app.post('/completeShopifyLink', (req, res) => { shopifyAPIs.completeShopifyLink(req, res) });

/* ====================== Vendoo APIs ======================== */
app.post('/loginVendoo', (req, res) => {vendooAPIs.loginVendoo(req, res); });
app.get('/getVendooConnectedMarketplaces', (req, res) => { vendooAPIs.getVendooConnectedMarketplaces(req, res); });
app.get('/getVendooImportLogs', (req, res) => { vendooAPIs.getVendooImportLogs(req, res); });
app.get('/getVendooStoreNameFromUrl', (req, res) => { vendooAPIs.getVendooStoreNameFromUrl(req, res); });
app.get('/getMarketItemDetails', (req, res) => { vendooAPIs.getMarketItemDetails(req, res); });
app.get('/reImportVendooItem', (req, res) => { vendooAPIs.reImportVendooItem(req, res); });
app.get('/getVendooClosets', async (req, res) => {
  const { userId, voUserId, marketsToImport } = req.query;
  try {
      if (marketsToImport?.length > 0) {
          const userRoleApiKey = await vendooAPIs.getUserRoleApiKeyFromDB(userId, voUserId);
          const accounts = await restAPIs.getAllAccounts(userId);
  
          const socket = utils.getSocketByUserId(userId);
          
          io.to(socket.id).emit('importStatus', JSON.stringify({imported: 0, failed: 0, total: 0, status: `Collecting items from vendoo.`}));
  
          const child = spawn('node', [path.join(__dirname, '/vendoo_apis/processImports.js'), JSON.stringify({userId, userRoleApiKey, accounts, marketsToImport})]);
          
          child.stdout.on('data', (data) => {
              try {
                  console.log(`stdout: ${data}`);
                  const progress = JSON.parse(data);
                  
                  if (progress) {
                      const socket = utils.getSocketByUserId(userId);
                      io.to(socket.id).emit('importStatus', progress);
                  }
              } catch (e) {};
          });
  
          child.stderr.on('data', (data) => {
              console.error(`stderr: ${data}`);
          });
  
          child.on('close', (code) => {
              console.log(`child process exited with code ${code}`);
              const socket = utils.getSocketByUserId(userId);
              io.to(socket.id).emit('importClose', code);
          });
  
          return res.status(200).json({ success: true, message: 'Process started.' });
      } else {
          return res.status(200).json({ success: false, message: 'No marketplace to import' });
      }
  } catch (e) {
      return res.status(200).json({ success: false, message: e.message || 'An error occured while importing items from Vendoo!' })
  }
});

/* ====================== Whatnot APIs ======================== */
app.post('/loginWhatnot', connectLimiter, (req, res) => { whatnotAPIs.loginWhatnot(req, res) });
app.post('/sendWhatnotVerifyCode', (req, res) => { whatnotAPIs.sendWhatnotVerifyCode(req, res) });
app.post('/saveWhatnotDetails', (req, res) => { whatnotAPIs.saveWhatnotDetails(req, res) });
app.get('/getWhatnotCategories', (req, res) => { whatnotAPIs.getWhatnotCategories_api(req, res) });
app.post('/whatnotGetMyUserData', (req, res) => { whatnotAPIs.whatnotGetMyUserData_api(req, res) })
app.get('/getWhatnotProductAttributes', (req, res) => { whatnotAPIs.getWhatnotProductAttributes_api(req, res) })
app.get('/getWhatnotShippingProfiles', (req, res) => { whatnotAPIs.getWhatnotShippingProfiles_api(req, res) })
app.get('/getRegionalShippingMetadata', (req, res) => { whatnotAPIs.getRegionalShippingMetadata(req, res) })
app.get('/getWhatnotLiveStreamsForSelection', (req, res) => { whatnotAPIs.getWhatnotLiveStreamsForSelection(req, res) })
app.post('/createWhatnotShippingProfile', (req, res) => { whatnotAPIs.createWhatnotShippingProfile(req, res) })
app.post('/publishOnWhatnot', (req, res) => { whatnotAPIs.publishOnWhatnot_api(req, res) });
app.get('/getWhatnotItemDetails', (req, res) => { whatnotAPIs.getWhatnotItemDetails_api(req, res) })
app.get('/getWhatnotCategoryDetails', (req, res) => { whatnotAPIs.getWhatnotCategoryDetails_api(req, res) })
app.post('/fillWhatnotCategories', (req, res) => { whatnotAPIs.fillWhatnotCategories(req, res) });
app.delete('/delistOnWhatnot', (req, res) => { whatnotAPIs.delistOnWhatnot_api(req, res) });
app.get('/getWhatnotItems', (req, res) => { whatnotAPIs.getWhatnotItems_api(req, res) });
app.get('/getValidWhatnotItemLink', (req, res) => { whatnotAPIs.getValidWhatnotItemLink(req, res) });
app.post('/importWhatnotFromPauseAccount', (req, res) => { whatnotAPIs.importWhatnotFromPauseAccount(req, res); });

/* ====================== Stripe APIs ======================== */
app.post('/stripeWebhook', (req, res) => { stripeAPIs.stripeWebhook(req, res); });

/* ====================== Magiscriptor APIs ======================== */
app.get('/getMgInfos', (req, res) => {restAPIs.getMgInfos(req, res); });
app.get('/getTones', (req, res) => {restAPIs.getTones(req, res); });
app.post('/saveTone', (req, res) => {restAPIs.saveTone(req, res); });
app.post('/updateTone', (req, res) => {restAPIs.updateTone(req, res); });
app.get('/getSignatures', (req, res) => {restAPIs.getSignatures(req, res); });
app.post('/saveSignature', (req, res) => {restAPIs.saveSignature(req, res); });
app.post('/updateSignature', (req, res) => {restAPIs.updateSignature(req, res); });
app.post('/generateMagiscription', (req, res) => {restAPIs.generateMagiscription(req, res); });
app.get('/getMagiscriptions', (req, res) => {restAPIs.getMagiscriptions(req, res); });
app.post('/setMgThumbs', (req, res) => {restAPIs.setMgThumbs(req, res); });
app.get('/getAllPausedAccounts', (req, res) => {restAPIs.getAllPausedAccounts(req, res); });

/* ====================== Gemini APIs ======================== */
app.post('/generateDetailsFromImage', (req, res) => { geminiAPIs.generateDetailsFromImage(req, res) });
app.post('/generateMarketDetailsFromImage', (req, res) => { geminiAPIs.generateMarketDetailsFromImage(req, res) });
app.post('/generateBasicDetailsForSmartFilling', (req, res) => { geminiAPIs.generateBasicDetailsForSmartFilling(req, res) })

/* ====================== Settings APIs  ======================== */
app.get('/getSettings', (req, res) => {restAPIs.getSettings(req, res); });
app.post('/updateSettings', (req, res) => {restAPIs.updateSettings(req, res); });
app.post('/updateRelistsBlacklistItems', (req, res) => { restAPIs.updateRelistsBlacklistItems(req, res); });
app.delete('/removeFromRelistBlacklist', (req, res) => { restAPIs.removeFromRelistBlacklist(req, res); });
app.get('/getRelistBlacklistItems', (req, res) => {restAPIs.getRelistBlacklistItems(req, res); });

/* ====================== Mercari Automation related APIs  ======================== */
app.get('/getMercariOTLSetting', (req, res) => {restAPIs.getMercariOTLSetting(req, res); });
app.post('/updateMercariOTLSetting', (req, res) => {restAPIs.updateMercariOTLSetting(req, res); });

app.get('/getMercariTodayStats', (req, res) => { mercariAPIs.getMercariTodayStats_api(req, res) });
app.get('/getMercariYesterdayStats', (req, res) => { mercariAPIs.getMercariYesterdayStats_api(req, res) });
app.get('/getMercariWeeklyStats', (req, res) => { mercariAPIs.getMercariWeeklyStats_api(req, res) });
app.get('/getMercariOTLLogs', (req, res) => { mercariAPIs.getMercariOTLLogs_api(req, res) });
app.get('/getMercariRelistLogs', (req, res) => { mercariAPIs.getMercariRelistLogs_api(req, res) });

app.get('/getMercariIndividualOTL', (req, res) => {mercariAPIs.getMercariIndividualOTL_api(req, res); });
app.post('/saveMercariIndividualOTL', (req, res) => {mercariAPIs.saveMercariIndividualOTL_api(req, res); });
app.delete('/deleteMercariIndividualOTL', (req, res) => {mercariAPIs.deleteMercariIndividualOTL_api(req, res); });

/* ====================== eBay Automation related APIs  ======================== */
app.get('/getEbayOTLSettings', (req, res) => { ebayAPIs.getEbayOTLSettings(req, res) });
app.post('/updateEbayOTLSettings', (req, res) => { ebayAPIs.updateEbayOTLSettings(req, res) });

app.get('/getEbayTodayStats', (req, res) => { ebayAPIs.getEbayTodayStats(req, res) })
app.get('/getEbayYesterdayStats', (req, res) => { ebayAPIs.getEbayYesterdayStats(req, res) })
app.get('/getEbayWeeklyStats', (req, res) => { ebayAPIs.getEbayWeeklyStats(req, res) })
app.get('/getEbayOTLLogs', (req, res) => { ebayAPIs.getEbayOTLLogs(req, res) })
app.get('/getEbayRelistLogs', (req, res) => { ebayAPIs.getEbayRelistLogs(req, res) })

app.get('/getEbayIndividualOTL', (req, res) => { ebayAPIs.getEbayIndividualOTL_api(req, res) });
app.delete('/deleteEbayIndividualOTL', (req, res) => { ebayAPIs.deleteEbayIndividualOTL(req, res) });
app.post('/saveEbayIndividualOTL', (req, res) => { ebayAPIs.saveEbayIndividualOTL(req, res) });

/* ====================== Whatnot Automation related APIs  ======================== */
app.get('/getWhatnotLinkedAccounts', (req, res) => { whatnotAPIs.getWhatnotLinkedAccounts(req, res) });
app.get('/getWhatnotAutomationSettings', (req, res) => { whatnotAPIs.getWhatnotAutomationSettings(req, res) });
app.post('/updateSelectedWhatnot', (req, res) => { whatnotAPIs.updateSelectedWhatnot(req, res) });
app.post('/updateWhatnotAutomationSettings', (req, res) => { whatnotAPIs.updateWhatnotAutomationSettings(req, res) });

app.get('/getWhatnotTodayStats', (req, res) => { whatnotAPIs.getWhatnotTodayStats(req, res) })
app.get('/getWhatnotYesterdayStats', (req, res) => { whatnotAPIs.getWhatnotYesterdayStats(req, res) })
app.get('/getWhatnotWeeklyStats', (req, res) => { whatnotAPIs.getWhatnotWeeklyStats(req, res) })
app.get('/getWhatnotFollowLogs', (req, res) => { whatnotAPIs.getWhatnotFollowLogs(req, res) })
app.get('/getWhatnotRelistLogs', (req, res) => { whatnotAPIs.getWhatnotRelistLogs(req, res) })

/* ====================== Scheduled Listings  ======================== */
app.post('/saveListingSchedule', (req, res) => { restAPIs.saveListingSchedule(req, res); })
app.delete('/removeListingSchedule', (req, res) => { restAPIs.removeListingSchedule(req, res) });
app.post('/updateTimeListingSchedule', (req, res) => { restAPIs.updateTimeListingSchedule(req, res) })
app.get('/getTimeListingScheduleRecords', (req, res) => { restAPIs.getTimeListingScheduleRecords(req, res) });

/* ====================== Other APIs for management ======================== */
app.post('/extendTrial', (req, res) => {restAPIs.extendTrial(req, res); });
app.post('/rerunEbayDelistAPIForSoldItems', (req, res) => {restAPIs.rerunEbayDelistAPIForSoldItems_api(req, res); });

app.post("/runPuppeteer", (req, res) => { restAPIs.runPuppeteer(req, res) })

/* ====================== Admin Panel APIs ======================== */

app.get('/api/admin/getCountryData', authenticateWhiteListedIPs, (req, res) => { restAPIs.getCountryData(req, res) });
app.get('/api/admin/getCreditInfo', authenticateWhiteListedIPs, (req, res) => { restAPIs.getCreditInfo(req, res) });
app.get('/api/admin/getCreditLogs', authenticateWhiteListedIPs, (req, res) => { restAPIs.getCreditLogs(req, res) });
app.get('/api/admin/getTrialCounts', authenticateWhiteListedIPs, (req, res) => { restAPIs.getTrialCounts(req, res) });
app.get('/api/admin/getOverviewData', authenticateWhiteListedIPs, (req, res) => { restAPIs.getOverviewData(req, res) });
app.get('/api/admin/getFailedDelists', authenticateWhiteListedIPs, (req, res) => { restAPIs.getFailedDelists(req, res) });
app.get('/api/admin/getFirstSubscriptions', authenticateWhiteListedIPs, (req, res) => { restAPIs.getFirstSubscriptions(req, res) });
app.get('/api/admin/getUserInventoryData', authenticateWhiteListedIPs, (req, res) => { restAPIs.getUserInventoryData(req, res) });
app.get('/api/admin/getLinkedTrialUser', authenticateWhiteListedIPs, (req, res) => { restAPIs.getLinkedTrialUser(req, res) });
app.get('/api/admin/getUserRelistingLogs', authenticateWhiteListedIPs, (req, res) => { restAPIs.getUserRelistingLogs(req, res) });
app.get('/api/admin/getUserListsSubs', authenticateWhiteListedIPs, (req, res) => { restAPIs.getUserListsSubs(req, res) });
app.get('/api/admin/getSpecificUserInfo', authenticateWhiteListedIPs, (req, res) => { restAPIs.getSpecificUserInfo(req, res) });
app.get('/api/admin/getRelistLogsStats', authenticateWhiteListedIPs, (req, res) => { restAPIs.getRelistLogsStats(req, res) });
app.get('/api/admin/getNotificationsPage', authenticateWhiteListedIPs, (req, res) => { restAPIs.getNotificationsPage(req, res) });
app.get('/api/admin/getSubscriptionsData', authenticateWhiteListedIPs, (req, res) => { restAPIs.getSubscriptionsData(req, res) });
app.get('/api/admin/getOverViewGraphsData', authenticateWhiteListedIPs, (req, res) => { restAPIs.getOverViewGraphsData(req, res) });
app.get('/api/admin/getRevenueData', authenticateWhiteListedIPs, (req, res) => { restAPIs.getRevenueData(req, res) });
app.get('/api/admin/getFailedPublishedLogs', authenticateWhiteListedIPs, (req, res) => { restAPIs.getFailedPublishedLogs(req, res) });
app.post('/api/admin/updateCreditInfo', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateCreditInfo(req, res) });
app.get('/api/admin/getAllUsersSubcriptionCreditsWithAccounts', authenticateWhiteListedIPs, (req, res) => { restAPIs.getAllUsersSubcriptionCreditsWithAccounts(req, res) });
app.get('/api/admin/getAllUserSubcriptionCredits', authenticateWhiteListedIPs, (req, res) => { restAPIs.getAllUserSubcriptionCredits(req, res) });
app.get('/api/admin/getInventoryData', authenticateWhiteListedIPs, (req, res) => { restAPIs.getInventoryData(req, res) });
app.post('/api/admin/updateListedId', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateListedId(req, res) });
app.get('/api/admin/getPaidConversionRate', authenticateWhiteListedIPs, (req, res) => { restAPIs.getPaidConversionRate(req, res) });
app.get('/api/admin/getUserIdByEmail', authenticateWhiteListedIPs, (req, res) => { restAPIs.getUserIdByEmail(req, res) });
app.get('/api/admin/getSalesStats', authenticateWhiteListedIPs, (req, res) => { restAPIs.getSalesStats(req, res) });
app.get('/api/admin/getSalesStatsGraph', authenticateWhiteListedIPs, (req, res) => { restAPIs.getSalesStatsGraph(req, res) });
app.get('/api/admin/getInventoryOverviewData', authenticateWhiteListedIPs, (req, res) => { restAPIs.getInventoryOverviewData(req, res) });
app.post('/api/admin/updateUserTotalCount', authenticateWhiteListedIPs, (req, res) => { restAPIs.updateUserTotalCount(req, res) });

/* ====================== Depop Automation related APIs  ======================== */
app.get('/getDepopLinkedAccounts', (req, res) => { depopAPIs.getDepopLinkedAccounts(req, res) });
app.post('/updateSelectedDepop', (req, res) => { depopAPIs.updateSelectedDepop(req, res) });
app.get('/getDepopOTLSettings', (req, res) => { depopAPIs.getDepopOTLSettings(req, res) });
app.get('/getDepopOTLLogs', (req, res) => { depopAPIs.getDepopOTLLogs(req, res) });
app.post('/updateDepopOTLSettings', (req, res) => { depopAPIs.updateDepopOTLSettings(req, res) });
app.get('/getDepopTodayStats', (req, res) => { depopAPIs.getDepopTodayStats(req, res) });
app.get('/getDepopYesterdayStats', (req, res) => { depopAPIs.getDepopYesterdayStats(req, res) });
app.get('/getDepopWeeklyStats', (req, res) => { depopAPIs.getDepopWeeklyStats(req, res) });
app.get('/getDepopCookieStatus', (req, res) => { depopAPIs.getDepopCookieStatus(req, res) });
app.get('/getDepopDailyOffersSent', (req, res) => { depopAPIs.getDepopDailyOffersSent(req, res) });

/* ====================== Depop Individual OTL APIs  ======================== */
app.get('/getDepopIndividualOTL', (req, res) => { depopAPIs.getDepopIndividualOTL_api(req, res) });
app.post('/saveDepopIndividualOTL', (req, res) => { depopAPIs.saveDepopIndividualOTL(req, res) });
app.delete('/deleteDepopIndividualOTL', (req, res) => { depopAPIs.deleteDepopIndividualOTL(req, res) });
app.post('/sendDepopIndividualOTLOffer', (req, res) => { depopAPIs.sendDepopIndividualOTLOffer(req, res) });

/* ====================== Depop Search/Filter APIs (Web API) ======================== */
app.get('/api/depop/search/categoryFilters', (req, res) => { depopAPIs.getDepopSearchCategoryFilters(req, res) });
app.get('/api/depop/search/filters/filterProductAttributes', (req, res) => { depopAPIs.getDepopSearchFilterProductAttributes(req, res) });
app.get('/api/depop/search/sizeFilters', (req, res) => { depopAPIs.getDepopSearchSizeFilters(req, res) });
app.get('/api/depop/search/attributes/brands/byId', (req, res) => { depopAPIs.getDepopSearchBrandsById(req, res) });
app.get('/api/depop/search/brands/all', (req, res) => { depopAPIs.getDepopSearchBrandsAll(req, res) });
app.get('/api/depop/search/products', (req, res) => { depopAPIs.getDepopSearchProducts(req, res) });

/* ====================== Depop Custom Categories ======================== */
app.post('/api/depop/customCategories', (req, res) => { depopAPIs.saveDepopCustomCategory(req, res) });
app.get('/api/depop/customCategories', (req, res) => { depopAPIs.getDepopCustomCategories(req, res) });
app.delete('/api/depop/customCategories', (req, res) => { depopAPIs.deleteDepopCustomCategory(req, res) });