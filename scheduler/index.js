"use strict"
const schedule = require('node-schedule');
const { pool, promisePool } = require('../db_connection');
const utils = require('../utils');
const poshmarkAPIs = require('../poshmark_apis');
const mercariAPIs = require('../mercari_apis');
const depopAPIs = require('../depop_apis');
const kidizenAPIs = require('../kidizen_apis');
const grailedAPIs = require('../grailed_apis');
const vintedAPIs = require('../vinted_apis');
const etsyAPIs = require('../etsy_apis');
const shopifyAPIs = require('../shopify_apis');
const whatnotAPIs = require('../whatnot_apis');
const restAPIs = require('../rest_apis');
const moment = require('moment');
const _ = require('lodash');
const { 
  LISTING_STATUS, 
  MARKETS, 
  EBAY_SITE_ID, 
  SUBSCRIBE_STATUS, 
  VIDEO_EXTENSIONS, 
  RELISTING_FREE_TRIAL_PLANS, 
  CROSSLISTING_ALLOWED_PLANS, 
  MAINTENANCE_ALLOWED_PLANS, 
  DELIST_ALLOWED_PLANS,
  RELISTING_ALLOWED_PLANS,
  SIDEKICK_PLANS,
  DELIST_NOT_REQUIRED,
  POSHMARK_DELIST_DELAY,
  SUBSCRIBE_TYPES,
  OTL_METHODS,
  MARKETS_NOT_SUPPORT
} = require('../consts');
const fs = require('fs-extra');
const ebayAPIs = require('../ebay_apis');
const axios = require('axios');
const { Strings } = require('../strings');
const { v4: uuidv4 } = require('uuid');
const postmark = require("postmark");
const postmarkClient = new postmark.ServerClient(process.env.POSTMARK_SERVER_TOKEN);
const Bluebird = require('bluebird');
const path = require('path');
const { retrieveSubscriptionListWithStatus } = require('../stripe_apis');
const Cryptr = require('cryptr');
const stripeClient = require('stripe');
const stripeCryptr = new Cryptr(process.env.STRIPE_CRYPTR_KEY)
const pskStripe = stripeClient(stripeCryptr.decrypt(process.env.PSK_STRIPE_SECRET_KEY));
const clStripe = stripeClient(process.env.CL_STRIPE_SECRET_KEY);
axios.defaults.maxContentLength = Infinity;

exports.runObservers = () => {
  this.runPoshmarkSalesObserver();
  this.runEbaySalesObserver();
  this.runMercariSalesObserver();
  this.runDepopSalesObserver();
  this.runWhatnotSalesObserver();
  this.runGrailedSalesObserver();
  this.runEtsySalesObserver();
  // this.runVintedSalesObserver();
  // this.runShopifySalesObserver();

  // run trial observers
  schedule.scheduleJob('0 */1 * * *', () => {
    const sql = 'UPDATE users SET isTrial=0 WHERE isTrial=1 AND usedCount >= totalCount';
    pool.query(sql, (err) => {
      if (err) throw err;
    })
  })
}

exports.scheduleEbayShippingServiceUpdate = async () => {
  const usFilePath = "ebay_apis/us_shipping_services.json";
  if (!(await fs.exists(usFilePath))) {
    ebayAPIs.getEbayDetails(EBAY_SITE_ID.US, "ShippingServiceDetails").then(details => {
      if (details.ShippingServiceDetails?.length > 0) {
        fs.writeFile(usFilePath, JSON.stringify(details.ShippingServiceDetails))
      }
    }).catch(e => {
      console.log(e.response?.data ?? e, { method: "scheduleShippingServiceUpdate" });
    });
  } else {
    schedule.scheduleJob('0 0 */7 * *', () => {
      ebayAPIs.getEbayDetails(EBAY_SITE_ID.US, "ShippingServiceDetails").then(details => {
        if (details.ShippingServiceDetails?.length > 0) {
          fs.writeFile(usFilePath, JSON.stringify(details.ShippingServiceDetails))
        }
      }).catch(e => {
        console.log(e.response?.data ?? e, { method: "scheduleShippingServiceUpdate" });
      });
    })
  }

  const caFilePath = "ebay_apis/ca_shipping_services.json";
  if (!(await fs.exists(caFilePath))) {
    ebayAPIs.getEbayDetails(EBAY_SITE_ID.CA, "ShippingServiceDetails").then(details => {
      if (details.ShippingServiceDetails?.length > 0) {
        fs.writeFile(caFilePath, JSON.stringify(details.ShippingServiceDetails))
      }
    }).catch(e => {
      console.log(e.response?.data ?? e, { method: "scheduleShippingServiceUpdate" });
    });
  } else {
    schedule.scheduleJob('0 0 */7 * *', () => {
      ebayAPIs.getEbayDetails(EBAY_SITE_ID.CA, "ShippingServiceDetails").then(details => {
        if (details.ShippingServiceDetails?.length > 0) {
          fs.writeFile(caFilePath, JSON.stringify(details.ShippingServiceDetails))
        }
      }).catch(e => {
        console.log(e.response?.data ?? e, { method: "scheduleShippingServiceUpdate" });
      });
    })
  }

  const ukFilePath = "ebay_apis/uk_shipping_services.json";
  if (!(await fs.exists(ukFilePath))) {
    ebayAPIs.getEbayDetails(EBAY_SITE_ID.UK, "ShippingServiceDetails").then(details => {
      if (details.ShippingServiceDetails?.length > 0) {
        fs.writeFile(ukFilePath, JSON.stringify(details.ShippingServiceDetails))
      }
    }).catch(e => {
      console.log(e.response?.data ?? e, { method: "scheduleShippingServiceUpdate" });
    });
  } else {
    schedule.scheduleJob('0 0 */7 * *', () => {
      ebayAPIs.getEbayDetails(EBAY_SITE_ID.UK, "ShippingServiceDetails").then(details => {
        if (details.ShippingServiceDetails?.length > 0) {
          fs.writeFile(ukFilePath, JSON.stringify(details.ShippingServiceDetails))
        }
      }).catch(e => {
        console.log(e.response?.data ?? e, { method: "scheduleShippingServiceUpdate" });
      });
    })
  }
}

exports.scheduleCheckEbayCategoryVersion = async () => {
  while(true) {
    const startTime = Date.now();

    // Check US category version
    let sql = "SELECT userId, ebayUserId, expireAt, accessToken FROM ebay_accounts WHERE siteId=? ORDER BY createdAt DESC LIMIT 1; " + 
              "SELECT version FROM ebay_category_version WHERE siteId=?"
    pool.query(sql, [EBAY_SITE_ID.US, EBAY_SITE_ID.US], async (err, results) => {
      if (err) throw err;
      if (results[0].length === 0) return;
      let { ebayUserId, expireAt, accessToken } = results[0][0];
      try {
        if (expireAt * 1000 <= Date.now()) {
          accessToken = await ebayAPIs.generateEbayAccessToken(ebayUserId);
        }
        const oldCategoryVersion = results[1][0]?.version;
        const { categoryTreeId, categoryTreeVersion } = await ebayAPIs.getEbayDefaultCategoryTreeId(accessToken, utils.getEbayMarketplaceId(EBAY_SITE_ID.US));
        if (oldCategoryVersion !== parseInt(categoryTreeVersion)) {
          console.info("===== Update eBay category version: ", { old: oldCategoryVersion, new: parseInt(categoryTreeVersion), site: "US" });
          ebayAPIs.fetchAndWriteEbayCategories(EBAY_SITE_ID.US);
        }
      } catch (e) {}
    });

    // Check CA category version
    sql = "SELECT userId, ebayUserId, expireAt, accessToken FROM ebay_accounts WHERE siteId=? ORDER BY createdAt DESC LIMIT 1; " + 
          "SELECT version FROM ebay_category_version WHERE siteId=?"
    pool.query(sql, [EBAY_SITE_ID.CA, EBAY_SITE_ID.CA], async (err, results) => {
      if (err) throw err;
      if (results[0].length === 0) return;
      let { expireAt, accessToken, ebayUserId } = results[0][0];
      try {
        if (expireAt * 1000 <= Date.now()) {
          accessToken = await ebayAPIs.generateEbayAccessToken(ebayUserId);
        }
        const oldCategoryVersion = results[1][0]?.version;
        const { categoryTreeId, categoryTreeVersion } = await ebayAPIs.getEbayDefaultCategoryTreeId(accessToken, utils.getEbayMarketplaceId(EBAY_SITE_ID.CA));
        if (oldCategoryVersion !== parseInt(categoryTreeVersion)) {
          console.info("===== Update eBay category version: ", { old: oldCategoryVersion, new: parseInt(categoryTreeVersion), site: "CA" });
          ebayAPIs.fetchAndWriteEbayCategories(EBAY_SITE_ID.CA);
        }
      } catch (e) {}
    });

    // Check UK category version
    sql = "SELECT userId, ebayUserId, expireAt, accessToken FROM ebay_accounts WHERE siteId=? ORDER BY createdAt DESC LIMIT 1; " + 
          "SELECT version FROM ebay_category_version WHERE siteId=?"
    pool.query(sql, [EBAY_SITE_ID.UK, EBAY_SITE_ID.UK], async (err, results) => {
      if (err) throw err;
      if (results[0].length === 0) return;
      let { expireAt, accessToken, ebayUserId } = results[0][0];
      try {
        if (expireAt * 1000 <= Date.now()) {
          accessToken = await ebayAPIs.generateEbayAccessToken(ebayUserId);
        }
        const oldCategoryVersion = results[1][0]?.version;
        const { categoryTreeId, categoryTreeVersion } = await ebayAPIs.getEbayDefaultCategoryTreeId(accessToken, utils.getEbayMarketplaceId(EBAY_SITE_ID.UK));
        if (oldCategoryVersion !== parseInt(categoryTreeVersion)) {
          console.info("===== Update eBay category version: ", { old: oldCategoryVersion, new: parseInt(categoryTreeVersion), site: "UK" });
          ebayAPIs.fetchAndWriteEbayCategories(EBAY_SITE_ID.UK);
        }
      } catch (e) {}
    });

    const endTime = Date.now();
    if ((endTime - startTime) < 8 * 60 * 60 * 1000) {  // 8 hours
      await utils.waitInMilliSec(8 * 60 * 60 * 1000 - (endTime - startTime))
    }
  }
}

exports.scheduleUpdateEbayOTLItems = async () => {
  schedule.scheduleJob("30 3 * * *", async () => {
    const sql = 'SELECT ebayUserId FROM ebay_otl_settings WHERE enabled=1'
    const [otlSettings] = await promisePool.query(sql);
    Bluebird.map(otlSettings, async (setting) => {
      const { ebayUserId } = setting;
      try {
        await ebayAPIs.updateEbayOTLItems(ebayUserId);
      } catch (e) {
        console.error("scheduleUpdateEbayOTLItems err: ", e, { ebayUserId })
        return;
      }
    }, { concurrency: 5 })
  })
}

exports.scheduleClearInventory = async () => {
  let scheduleAt = "0 3 * * *";
  if (process.env.SERVER_ID == 1) {
    scheduleAt = "0 4 * * *";
  } else if (process.env.SERVER_ID == 2) {
    scheduleAt = "0 5 * * *";
  }
  schedule.scheduleJob(scheduleAt, async () => {
    // Run clear inventory
    let sql = 'SELECT id AS userId, sCusId AS clCusId, username, email, createdAt FROM users WHERE isTester=0 AND isTrial=0'
    const [userIds] = await promisePool.query(sql);
    Bluebird.map(userIds, async ({ userId, clCusId, username, email, createdAt }) => {
      try {
        sql = 'SELECT COUNT(*) FROM inventory WHERE userId=?'
        const [inventories] = await promisePool.query(sql, [userId]);
        if (inventories[0]['COUNT(*)'] === 0) return;
        // Get psk customer id
        const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getPSKCustomerId", { params: { email } })
        const pskCusId = resp.data.data;
        
        const [PSKSubs, CLSubs] = await Promise.all([
          retrieveSubscriptionListWithStatus(pskStripe, pskCusId, 'all'), 
          retrieveSubscriptionListWithStatus(clStripe, clCusId, 'all')
        ])
        const allSubs = _.flatten([PSKSubs.data, CLSubs.data]);

        const activeStatuses = ['active', 'past_due', 'incomplete', 'trialing', 'unpaid'];
        const inactiveStatuses = ['canceled', 'incomplete_expired'];
        const activeSubs = allSubs.filter(sub => activeStatuses.includes(sub.status));
        const cancelledSubs = allSubs.filter(sub => inactiveStatuses.includes(sub.status));
       
        if (activeSubs.length > 0) return;
        let cancelledAt = _.last(_.sortBy(cancelledSubs, ['canceled_at']))?.canceled_at;
        if (!cancelledAt) {
          cancelledAt = moment(createdAt).add(7, 'd')
        } else {
          cancelledAt = moment(cancelledAt * 1000);
        }
        // Calc date diff from cancelled date
        const dateDiffFromNow = moment().diff(cancelledAt, 'd');
        const buildEmailBody = (inExpireDays) => {
          const expireDate = moment().add(inExpireDays, 'd').format("MM/DD/YYYY")
          return `
            <p><strong>Hi ${_.capitalize(username)}</strong></p>
            <p>We're reaching out to remind you that your Crosslisting data is scheduled for removal in 30 days, on ${expireDate}</p>
            <p>As part of our regular data management and system updates, any outdated or unused Crosslisting information is periodically cleared to ensure optimal performance and compliance with our data retention policies.</p>
            <p>
            <strong>What you need to know:</strong>
            </p>
            <div> - The data affected includes all inventories, linked marketplaces, inventory managements, etc.</div>
            <div> - If you still need this data, please subscribe again to back it up or contact us before the removal date.</div>
            <div> - After the removal, the data will no longer be recoverable.</div>
            <p>If you have any questions or concerns, or if you believe this data should not be deleted, please contact us at support@poshsidekick.com.</p>
            <p />
            <p>Thank you for your attention to this matter.<br />Best regards,<br />Sidekick Tools Team</p>
          `
        }
        if (dateDiffFromNow === 60) {
          const message = buildEmailBody(30)
          await postmarkClient.sendEmail({
            From: "Sidekick Tools<support@poshsidekick.com>",
            To: email,
            Subject: `Crosslisting Data Will Be Removed in 30 Days`,
            HtmlBody: message,
            MessageStream: "resubscribereminder60"
          });
        } else if (dateDiffFromNow === 80) {
          const message = buildEmailBody(10)
          await postmarkClient.sendEmail({
            From: "Sidekick Tools<support@poshsidekick.com>",
            To: email,
            Subject: `Crosslisting Data Will Be Removed in 10 Days`,
            HtmlBody: message,
            MessageStream: "resubscribereminder80"
          });
        } else if (dateDiffFromNow >= 90) {
          // Delete all CL data
          await utils.deleteAllInventories(userId);
          sql = utils.deleteUserDataQueries(userId);
          await promisePool.query(sql);
          utils.writeLog( '_Clear_Inventory', JSON.stringify({ userId, cancelledAt, dateDiffFromNow, allSubs }, "global"));
        }
      } catch (e) {
        console.error("scheduleClearInventory err: ", e, {userId, clCusId});
      }
    }, { concurrency: 5 });
    
  })
}

exports.scheduleRemoveInvalidInventory = async () => {
  let scheduleAt = "40 * * * *";
  schedule.scheduleJob(scheduleAt, async () => {
    try {
      let sql = 'SELECT id FROM inventory WHERE photos IS NULL;'
      const [results] = await promisePool.query(sql);
      if (results.length === 0) {
        return;
      }
      const inventoryIds = results.map(r => r.id);
      // //delete all images
      // await Promise.all(inventoryIds.map((inventoryId) => {
      //   utils.deleteS3Folder(process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + inventoryId + '/').catch(() => {});
      // }));
      const queryArr = [];
      const queryParams = [];
      queryArr.push('DELETE FROM inventory WHERE id IN (?)');
      queryParams.push(inventoryIds);
      queryArr.push('DELETE FROM publish_logs WHERE inventoryId IN (?)');
      queryParams.push(inventoryIds);
      const markets = Object.entries(MARKETS).map(([key]) => MARKETS[key].toLowerCase());
      markets.map(market => {
        queryArr.push(`DELETE FROM ${market}_inventory WHERE inventoryId IN (?)`)
        queryParams.push(inventoryIds);
      })
      if (queryArr.length === 0) {        
        return;
      }
      pool.query(_.join(queryArr, '; '), queryParams, (err) => {
        if (err) throw err;
        console.log("===== Removed Invalid Inventories Count:", inventoryIds.length)
        return;
      });
    } catch(e) {
      console.log("===== schedule remove inventory exception:", e)
      return;
    }
  })
}

exports.scheduleReleaseProxy = () => {
  schedule.scheduleJob("0 2 * * *", async () => {
    let sql = 'SELECT u.id, s.subscriptionType, s.status FROM users u LEFT JOIN subscriptions s ON (u.id=s.userId) ' + 
              'WHERE u.isTrial=0 AND u.isTester=0';
    const [results] = await promisePool.query(sql)
    if (results.length === 0) return;
    const userIds = [];
    results.forEach(result => {
      const { id, subscriptionType, status } = result;
      if (!CROSSLISTING_ALLOWED_PLANS.includes(subscriptionType) || status !== SUBSCRIBE_STATUS.active) {
        userIds.push(id);
      }
    })
    sql = "SELECT proxyPort FROM proxyrack_ports WHERE userId IN (?)"
    const [proxyPorts] = await promisePool.query(sql, [userIds]);
    if (proxyPorts.length > 0) {
      proxyPorts.forEach(proxyPort => {
        utils.releaseProxyRack({ port: proxyPort.proxyport })
      })
    }
    sql = "UPDATE poshmark_accounts SET proxy=NULL WHERE userId IN (?);"
    sql += "UPDATE mercari_accounts SET proxy=NULL WHERE userId IN (?);"
    sql += "UPDATE depop_accounts SET proxy=NULL WHERE userId IN (?);"
    sql += "UPDATE ebay_accounts SET proxy=NULL WHERE userId IN (?);"
    sql += "UPDATE kidizen_accounts SET proxy=NULL WHERE userId IN (?);"
    sql += "UPDATE proxyrack_ports SET userId=NULL, country=NULL WHERE userId IN (?)"
    pool.query(sql, [userIds, userIds, userIds, userIds, userIds, userIds]);
  })
}

exports.scheduleRenewDailyCount = () => {
  const rule = new schedule.RecurrenceRule();
  rule.hour = 0;
  rule.minute = 0;
  rule.second = 0;
  rule.tz = "America/New_York";
  schedule.scheduleJob(rule, () => {
    let sql = 'UPDATE relisting_settings SET relistedCount=0;'
    sql += 'UPDATE users SET mgUsedCount=0;'
    sql += 'UPDATE vinted_accounts SET listedCount=0;'
    
    // delete old records in mercari_daily_stats
    sql += `DELETE FROM mercari_daily_stats WHERE createdAt < DATE_SUB(NOW(), INTERVAL 7 DAY);`;
    // delete old records in mercari_otl_log
    sql += `DELETE FROM mercari_otl_logs WHERE createdAt < DATE_SUB(NOW(), INTERVAL 7 DAY);`;

    // delete old records in ebay_daily_stats
    sql += `DELETE FROM ebay_daily_stats WHERE createdAt < DATE_SUB(NOW(), INTERVAL 7 DAY);`;
    // delete old records in ebay_otl_log
    sql += `DELETE FROM ebay_otl_logs WHERE createdAt < DATE_SUB(NOW(), INTERVAL 7 DAY);`;

    // delete old records in whatnot_daily_stats
    sql += `DELETE FROM whatnot_daily_stats WHERE createdAt < DATE_SUB(NOW(), INTERVAL 7 DAY);`;
    // delete old records in whatnot_follow_logs
    sql += `DELETE FROM whatnot_follow_logs WHERE createdAt < DATE_SUB(NOW(), INTERVAL 7 DAY);`;

    pool.query(sql);
  });
}

exports.scheduleCheckRelistingTrial = () => {
  const rule = new schedule.RecurrenceRule();
  rule.hour = 1;
  rule.minute = 0;
  rule.second = 0;
  rule.tz = "America/New_York";
  schedule.scheduleJob(rule, () => {
    let sql = 'SELECT s.userId, u.email FROM subscriptions s LEFT JOIN users u ON (s.userid=u.id) WHERE ' + 
              's.createdAt <= CURRENT_DATE() - INTERVAL 7 DAY AND s.subscriptionType IN (?) AND s.status=? AND u.relistingTrialEnded=?'

    pool.query(sql, [RELISTING_FREE_TRIAL_PLANS, SUBSCRIBE_STATUS.active, 0], (err, results) => {
      if (err) throw err;
      let queryArr =[];
      let queryParams = [];
      if (results.length === 0) return;
      results.forEach(result => {
        queryArr.push('UPDATE users SET relistingTrialEnded=1 WHERE id=?')
        queryParams.push(result.userId)
      })
      pool.query(_.join(queryArr, ';'), queryParams)
    });
  })
}

exports.runPoshmarkSalesObserver = async () => {
  // run poshmark sales observers
  while(true) {
    const startTime = Date.now();
    const sql = 
    'SELECT pa.pmUserId FROM poshmark_accounts pa LEFT JOIN subscriptions s ON (pa.userId=s.userId) LEFT JOIN user_settings se ON (pa.userId=se.userId) WHERE pa.isExpired=0 AND pa.area != ? AND s.subscriptionType IN (?) AND s.status=? AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL); ' + 
    'SELECT pa.pmUserId FROM poshmark_accounts pa LEFT JOIN users u ON (pa.userId=u.id) LEFT JOIN user_settings se ON (pa.userId=se.userId) WHERE pa.isExpired=0 AND pa.area != ? AND (u.isTrial=1 OR u.isTester=1) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL)';
    let [results] = await promisePool.query(sql, ['gb', DELIST_ALLOWED_PLANS, SUBSCRIBE_STATUS.active, 'gb']);
    let accounts = _.uniqBy([...results[0], ...results[1]], 'pmUserId');
    if (accounts.length === 0) {
      await utils.waitInMilliSec(10 * 60 * 1000);
      continue;
    };
    await Bluebird.map(accounts, (acc) => {
      return this.runPoshmarkSalesObserverById(acc.pmUserId) 
    }, { concurrency: 3 })
    accounts = null;
    results = null;
    const endTime = Date.now();
    if ((endTime - startTime) < 10 * 60 * 1000) {  // 10 mins
      await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime))
    }
  }
}

exports.runPoshmarkSalesObserverById = async (pmUserId) => {
  try {
    let sql = 'SELECT userId, pmObservedAt FROM observers WHERE pmUserId LIKE ?; SELECT isExpired FROM poshmark_accounts WHERE pmUserId=?';
    const [results] = await promisePool.query(sql, [`%${pmUserId}%`, pmUserId]);
    if (results[0].length === 0 || results[1].length === 0) return;
    const { userId, pmObservedAt } = results[0][0];
    const { isExpired } = results[1][0];
    if (isExpired) {
      return;
    }
    await this.checkPoshmarkSaledItemsAndDelist(userId, pmUserId);
  } catch (e) {
    return;
  }
}

exports.runDepopSalesObserver = async () => {
  // run depop sales observers
  while(true) {
    const startTime = Date.now();
    const sql = 'SELECT da.dpUserId FROM depop_accounts da LEFT JOIN subscriptions s ON (da.userId=s.userId) LEFT JOIN user_settings se ON (da.userId=se.userId) WHERE da.isExpired=0 AND s.subscriptionType IN (?) AND s.status=? AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL); ' + 
                'SELECT da.dpUserId FROM depop_accounts da LEFT JOIN users u ON (da.userId=u.id) LEFT JOIN user_settings se ON (da.userId=se.userId) WHERE da.isExpired=0 AND (u.isTrial=1 OR u.isTester=1) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL)';
    let [results] = await promisePool.query(sql, [DELIST_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);
    let accounts = _.uniqBy([...results[0], ...results[1]], 'dpUserId');
    if (accounts.length === 0) {
      await utils.waitInMilliSec(10 * 60 * 1000);
      continue;
    };
    await Bluebird.map(accounts, async (acc) => {
      await utils.waitInMilliSec(500);
      return this.runDepopSalesObserverById(acc.dpUserId);
    }, { concurrency: 1 })
    accounts = null;
    results = null;
    const endTime = Date.now();
    if ((endTime - startTime) < 10 * 60 * 1000) {
      await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
    }
  }
  
}

exports.runDepopSalesObserverById = async (dpUserId) => {
  try {
    const sql = 'SELECT userId, dpObservedAt FROM observers WHERE dpUserId LIKE ?; SELECT isExpired FROM depop_accounts WHERE dpUserId=?';
    const [results] = await promisePool.query(sql, [`%${dpUserId}%`, dpUserId]);
    if (results[0].length === 0 || results[1].length === 0) return;
    const { userId, dpObservedAt } = results[0][0];
    const { isExpired } = results[1][0];
    if (isExpired) return;
    await this.checkDepopSaledItemsAndDelist(userId, dpUserId);
  } catch (e) {
    return;
  }
}

exports.runMercariSalesObserver = async () => {
  while(true) {
    const startTime = Date.now();
    // run mercari sales observer
    const sql = 'SELECT ma.mcrUserId FROM mercari_accounts ma LEFT JOIN subscriptions s ON (ma.userId=s.userId) LEFT JOIN user_settings se ON (ma.userId=se.userId) WHERE ma.isExpired=0 AND s.subscriptionType IN (?) AND s.status=? AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL); ' + 
                'SELECT ma.mcrUserId FROM mercari_accounts ma LEFT JOIN users u ON (ma.userId=u.id) LEFT JOIN user_settings se ON (ma.userId=se.userId) WHERE ma.isExpired=0 AND (u.isTrial=1 OR u.isTester=1) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL)';
    let [results] = await promisePool.query(sql, [DELIST_ALLOWED_PLANS, SUBSCRIBE_STATUS.active])
    let accounts = _.uniqBy([...results[0], ...results[1]], 'mcrUserId')
    if (accounts.length === 0) {
      await utils.waitInMilliSec(10 * 60 * 1000);
      continue;
    };
    await Bluebird.map(accounts, (acc) => {
      return this.runMercariSalesObserverById(acc.mcrUserId);
    }, { concurrency: 3 });
    accounts = null;
    results = null;
    const endTime = Date.now();
    if ((endTime - startTime) < 10 * 60 * 1000) {
      await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.runMercariSalesObserverById = async (mcrUserId) => {
  try {
    const sql = 'SELECT userId, mcrObservedAt FROM observers WHERE mcrUserId LIKE ?';
    const [results] = await promisePool.query(sql, [`%${mcrUserId}%`]);
    if (results.length === 0) return;
    const { userId, mcrObservedAt } = results[0];
    await this.checkMercariSaledItemsAndDelist(userId, mcrUserId);
  } catch (e) {
    return;
  }
}

exports.runEbaySalesObserver = async () => {
  while(true) {
    const startTime = Date.now();
    // run ebay sales observers
    const sql = 'SELECT ea.ebayUserId FROM ebay_accounts ea LEFT JOIN subscriptions s ON (ea.userId=s.userId) LEFT JOIN user_settings se ON (ea.userId=se.userId) WHERE ea.isExpired=0 AND s.subscriptionType IN (?) AND s.status=? AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL); ' + 
                'SELECT ea.ebayUserId FROM ebay_accounts ea LEFT JOIN users u ON (ea.userId=u.id) LEFT JOIN user_settings se ON (ea.userId=se.userId) WHERE ea.isExpired=0 AND (u.isTrial=1 OR u.isTester=1) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL)';
    let [results] = await promisePool.query(sql, [DELIST_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);
    let accounts = _.uniqBy([...results[0], ...results[1]], 'ebayUserId')
    if (accounts.length === 0) {
      await utils.waitInMilliSec(10 * 60 * 1000);
      continue;
    };
    await Bluebird.map(accounts, (acc) => {
      return this.runEbaySalesObserverById(acc.ebayUserId);
    }, { concurrency: 3 });
    accounts = null;
    results = null;
    const endTime = Date.now();
    if ((endTime - startTime) < 10 * 60 * 1000) {
      await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.runEbaySalesObserverById = async (ebayUserId) => {
  try {
    let sql = "SELECT userId, ebayObservedAt FROM observers WHERE ebayUserId LIKE ?; SELECT isExpired FROM ebay_accounts WHERE ebayUserId=?"
    const [results] = await promisePool.query(sql, [`%${ebayUserId}%`, ebayUserId]);
    if (results[0].length === 0 || results[1].length === 0) return;
    const { userId, ebayObservedAt } = results[0][0];
    const { isExpired } = results[1][0];
    if (isExpired) return;
    await this.checkEbaySaledItemsAndDelist(userId, ebayUserId);
  } catch (e) {
    return;
  }
}

// exports.runKidizenSalesObserver = async () => {
//   while(true) {
//     const startTime = Date.now();
//     const sql = 'SELECT ka.username FROM kidizen_accounts ka LEFT JOIN subscriptions s ON (ka.userId=s.userId) WHERE ka.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
//                 'SELECT ka.username FROM kidizen_accounts ka LEFT JOIN users u ON (ka.userId=u.id) WHERE ka.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
//     let [results] = await promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);
//     let accounts = _.uniqBy([...results[0], ...results[1]], 'username');
//     if (accounts.length === 0) {
//       await utils.waitInMilliSec(10 * 60 * 1000);
//       continue;
//     }
//     await Bluebird.map(accounts, (acc) => {
//       return this.runKidizenSalesObserverById(acc.username);
//     }, { concurrency: 3 });
//     accounts = null;
//     results = null;
//     const endTime = Date.now();
//     if ((endTime - startTime) < 10 * 60 * 1000) {
//       await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
//     }
//   }
// }

// exports.runKidizenSalesObserverById = async (kzUsername) => {
//   try {
//     const sql = 'SELECT userId, kzObservedAt FROM observers WHERE kzUsername LIKE ?; SELECT isExpired FROM kidizen_accounts WHERE username=?';
//     const [results] = await promisePool.query(sql, [`%${kzUsername}%`, kzUsername]);
//     if (results[0].length === 0 || results[1].length === 0) return;
//     const { userId, kzObservedAt } = results[0][0];
//     const { isExpired } = results[1][0];
//     if (isExpired) return;
//     await this.checkKidizenSaledItemsAndDelist(userId, kzUsername);
//   } catch (e) {
//     return;
//   }
// }

exports.runGrailedSalesObserver = async () => {
  // run grailed sales observers
  while(true) {
    const startTime = Date.now();
    const sql = 'SELECT gd.gdUserId FROM grailed_accounts gd LEFT JOIN subscriptions s ON (gd.userId=s.userId) LEFT JOIN user_settings se ON (gd.userId=se.userId) WHERE gd.isExpired=0 AND s.subscriptionType IN (?) AND s.status=? AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL); ' + 
                'SELECT gd.gdUserId FROM grailed_accounts gd LEFT JOIN users u ON (gd.userId=u.id) LEFT JOIN user_settings se ON (gd.userId=se.userId) WHERE gd.isExpired=0 AND (u.isTrial=1 OR u.isTester=1) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL)';
    let [results] = await promisePool.query(sql, [DELIST_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);
    let accounts = _.uniqBy([...results[0], ...results[1]], 'gdUserId');
    if (accounts.length === 0) {
      await utils.waitInMilliSec(10 * 60 * 1000);
      continue;
    };
    await Bluebird.map(accounts, (acc) => {
      return this.runGrailedSalesObserverById(acc.gdUserId);
    }, { concurrency: 3 });
    accounts = null;
    results = null;
    const endTime = Date.now();
    if ((endTime - startTime) < 10 * 60 * 1000) {
      await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.runGrailedSalesObserverById = async (gdUserId) => {
  try {
    const sql = 'SELECT userId, gdObservedAt FROM observers WHERE gdUserId LIKE ?; SELECT isExpired FROM grailed_accounts WHERE gdUserId=?';
    const [results] = await promisePool.query(sql, [`%${gdUserId}%`, gdUserId]);
    if (results[0].length === 0 || results[1].length === 0) return;
    const { userId, gdObservedAt } = results[0][0];
    const { isExpired } = results[1][0];
    if (isExpired) return;
    await this.checkGrailedSaledItemsAndDelist(userId, gdUserId);
  } catch (e) {
    return;
  }
}

// exports.runVintedSalesObserver = async () => {
//   // run vinted sales observers
//   while(true) {
//     const startTime = Date.now();
//     const sql = 'SELECT vd.vdUserId FROM vinted_accounts vd LEFT JOIN subscriptions s ON (vd.userId=s.userId) WHERE vd.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
//                 'SELECT vd.vdUserId FROM vinted_accounts vd LEFT JOIN users u ON (vd.userId=u.id) WHERE vd.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
//     let [results] = await promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);
//     let accounts = _.uniqBy([...results[0], ...results[1]], 'vdUserId');
//     if (accounts.length === 0) {
//       await utils.waitInMilliSec(10 * 60 * 1000);
//       continue;
//     };
//     await Bluebird.map(accounts, (acc) => {
//       return this.runVintedSalesObserverById(acc.vdUserId);
//     }, { concurrency: 3 });
//     accounts = null;
//     results = null;
//     const endTime = Date.now();
//     if ((endTime - startTime) < 10 * 60 * 1000) {
//       await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
//     }
//   }
// }

// exports.runVintedSalesObserverById = async (vdUserId) => {
//   try {
//     const sql = 'SELECT userId, vdObservedAt FROM observers WHERE vdUserId LIKE ?; SELECT isExpired FROM vinted_accounts WHERE vdUserId=?';
//     const [results] = await promisePool.query(sql, [`%${vdUserId}%`, vdUserId]);
//     if (results[0].length === 0 || results[1].length === 0) return;
//     const { userId, vdObservedAt } = results[0][0];
//     const { isExpired } = results[1][0];
//     if (isExpired) return;
//     await this.checkVintedSaledItemsAndDelist(userId, vdUserId);
//   } catch (e) {
//     return;
//   }
// }

exports.runEtsySalesObserver = async () => {
  // run etsy sales observers
  while(true) {
    const startTime = Date.now();
    const sql = 'SELECT et.etUserId FROM etsy_accounts et LEFT JOIN subscriptions s ON (et.userId=s.userId) LEFT JOIN user_settings se ON (et.userId=se.userId) WHERE et.isExpired=0 AND s.subscriptionType IN (?) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL); ' + 
                'SELECT et.etUserId FROM etsy_accounts et LEFT JOIN users u ON (et.userId=u.id) LEFT JOIN user_settings se ON (et.userId=se.userId) WHERE et.isExpired=0 AND (u.isTrial=1 OR u.isTester=1) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL)';
    let [results] = await promisePool.query(sql, [DELIST_ALLOWED_PLANS]);
    let accounts = _.uniqBy([...results[0], ...results[1]], 'etUserId');
    if (accounts.length === 0) {
      await utils.waitInMilliSec(10 * 60 * 1000);
      continue;
    };
    await Bluebird.map(accounts, (acc) => {
      return this.runEtsySalesObserverById(acc.etUserId);
    }, { concurrency: 3 });
    accounts = null;
    results = null;
    const endTime = Date.now();
    if ((endTime - startTime) < 10 * 60 * 1000) {
      await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.runWhatnotSalesObserver = async () => {
  while(true) {
    const startTime = Date.now();
    const sql = 'SELECT wa.wnUserId FROM whatnot_accounts wa LEFT JOIN subscriptions s ON (wa.userId=s.userId) LEFT JOIN user_settings se ON (wa.userId=se.userId) WHERE wa.isExpired=0 AND s.subscriptionType IN (?) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL); ' + 
                'SELECT wa.wnUserId FROM whatnot_accounts wa LEFT JOIN users u ON (wa.userId=u.id) LEFT JOIN user_settings se ON (wa.userId=se.userId) WHERE wa.isExpired=0 AND (u.isTrial=1 OR u.isTester=1) AND (se.isDelistSoldItemEnabled=1 OR se.isDelistSoldItemEnabled IS NULL)';
    let [results] = await promisePool.query(sql, [DELIST_ALLOWED_PLANS]);
    let accounts = _.uniqBy([...results[0], ...results[1]], 'wnUserId');
    if (accounts.length === 0) {
      await utils.waitInMilliSec(10 * 60 * 1000);
      continue;
    };
    await Bluebird.map(accounts, (acc) => {
      return this.runWhatnotSalesObserverById(acc.wnUserId);
    }, { concurrency: 3 });
    accounts = null;
    results = null;
    const endTime = Date.now();
    if ((endTime - startTime) < 10 * 60 * 1000) {
      await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.runWhatnotSalesObserverById = async (wnUserId) => {
  try {
    const sql = 'SELECT userId, wnObservedAt FROM observers WHERE wnUserId LIKE ?; SELECT isExpired FROM whatnot_accounts WHERE wnUserId=?';
    const [results] = await promisePool.query(sql, [`%${wnUserId}%`, wnUserId]);
    if (results[0].length === 0 || results[1].length === 0) return;
    const { userId, wnObservedAt } = results[0][0];
    const { isExpired } = results[1][0];
    if (isExpired) return;
    await this.checkWhatnotSaledItemsAndDelist(userId, wnUserId);
  } catch (e) {
    return;
  }
}

exports.runEtsySalesObserverById = async (etUserId) => {
  try {
    const sql = 'SELECT userId, etObservedAt FROM observers WHERE etUserId LIKE ?; SELECT isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [`%${etUserId}%`, etUserId]);
    if (results[0].length === 0 || results[1].length === 0) return;
    const { userId, etObservedAt } = results[0][0];
    const { isExpired } = results[1][0];
    if (isExpired) return;
    await this.checkEtsySaledItemsAndDelist(userId, etUserId);
  } catch (e) {
    return;
  }
}

// exports.runShopifySalesObserver = async () => {
//   // run shopify sales observers
//   while(true) {
//     const startTime = Date.now();
//     const sql = 'SELECT sh.shUserId FROM shopify_accounts sh LEFT JOIN subscriptions s ON (sh.userId=s.userId) WHERE sh.isExpired=0 AND s.subscriptionType IN (?); ' + 
//                 'SELECT sh.shUserId FROM shopify_accounts sh LEFT JOIN users u ON (sh.userId=u.id) WHERE sh.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
//     const [results] = await promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS]);
//     const accounts = _.uniqBy([...results[0], ...results[1]], 'shUserId');
//     if (accounts.length === 0) {
//       await utils.waitInMilliSec(10 * 60 * 1000);
//       continue;
//     };
//     await Bluebird.map(accounts, (acc) => {
//       return this.runShopifySalesObserverById(acc.shUserId);
//     }, { concurrency: 3 });
//     const endTime = Date.now();
//     if ((endTime - startTime) < 10 * 60 * 1000) {
//       await utils.waitInMilliSec(10 * 60 * 1000 - (endTime - startTime));
//     }
//   }
// }

// exports.runShopifySalesObserverById = async (shUserId) => {
//   let sql = 'SELECT userId, shObservedAt FROM observers WHERE shUserId LIKE ?; SELECT isExpired FROM shopify_accounts WHERE shUserId=?';
//   const [results] = await promisePool.query(sql, [`%${shUserId}%`, shUserId]);
//   if (results[0].length === 0 || results[1].length === 0) return;
//   const { userId } = results[0][0];
//   const { isExpired } = results[1][0];
//   if (isExpired) return;
//   await this.checkShopifySaledItemsAndDelist(userId, shUserId);
// }

exports.checkPoshmarkSaledItemsAndDelist = async (userId, pmUserId) => {
  try {
    const saledItems = await this.getSaledPoshmarkInventoryItems(userId, pmUserId);
    let sql;
    if (saledItems?.length > 0) {
      const promises = saledItems.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS.poshmark}_${result.area}`, result.soldPrice, result.listedId));
      await Promise.allSettled(promises);
    } 
    sql = 'UPDATE observers SET pmObservedAt=? WHERE pmUserId LIKE ?';
    await promisePool.query(sql, [new Date(), `%${pmUserId}%`]);
  } catch (e) {
    console.log("===== Exception in checkPoshmarkSaledItemsAndDelist:", e);
    throw e;
  }
}

exports.checkMercariSaledItemsAndDelist = async (userId, mcrUserId) => {
  const saledItems = await this.getSaledMercariInventoryItems(userId, mcrUserId);
  let sql;
  if (saledItems?.length > 0) {
    sql = 'SELECT inventoryId, area FROM mercari_inventory WHERE listedId IN (?);';
    const [results] = await promisePool.query(sql, [saledItems]);
    if (results.length === 0) {
      sql = 'UPDATE observers SET mcrObservedAt=? WHERE mcrUserId LIKE ?';
      pool.query(sql, [new Date(), `%${mcrUserId}%`], (err) => {
        if (err) throw err;
      });
    } else {
      await Promise.allSettled(results.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS.mercari}_${result.area}`)))
      sql = 'UPDATE observers SET mcrObservedAt=? WHERE mcrUserId LIKE ?';
      pool.query(sql, [new Date(), `%${mcrUserId}%`], (err) => {
        if (err) throw err;
      });
    }
  } else {
    sql = "UPDATE observers SET mcrObservedAt=? WHERE mcrUserId LIKE ?";
    pool.query(sql, [new Date(), `%${mcrUserId}%`], (err) => {
      if (err) throw err;
    });
  }
}

exports.checkDepopSaledItemsAndDelist = async (userId, dpUserId) => {
  const saledItems = await this.getSaledDepopInventoryItems(userId, dpUserId);
  let sql;
  if (saledItems?.length > 0) {
    sql = 'SELECT inventoryId, area FROM depop_inventory WHERE listedId IN (?);';
    const [results] = await promisePool.query(sql, [saledItems])
    if (results.length === 0) {
      sql = 'UPDATE observers SET dpObservedAt=? WHERE dpUserId LIKE ?'
      pool.query(sql, [new Date(), `%${dpUserId}%`], (err) => {
        if (err) throw err;
      })
    } else {
      await Promise.allSettled(results.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS.depop}_${result.area}`)));
      sql = "UPDATE observers SET dpObservedAt=? WHERE dpUserId LIKE ?";
      pool.query(sql, [new Date(), `%${dpUserId}%`], (err) => {
        if (err) throw err;
      });
    }
  } else {
    sql = 'UPDATE observers SET dpObservedAt=? WHERE dpUserId LIKE ?'
    pool.query(sql, [new Date(), `%${dpUserId}%`], (err) => {
      if (err) throw err;
    })
  }
}

exports.checkEbaySaledItemsAndDelist = async (userId, ebayUserId) => {
  const saledItems = await this.getSaledEbayInventoryItems(userId, ebayUserId);
  let sql;
  if (saledItems?.length > 0) {
    sql = "SELECT inventoryId, area FROM ebay_inventory WHERE listedId IN (?);"
    const [results] = await promisePool.query(sql, [saledItems]);
    if (results.length === 0) {
      sql = "UPDATE observers SET ebayObservedAt=? WHERE ebayUserId LIKE ?"
      pool.query(sql, [new Date(), `%${ebayUserId}%`], (err) => {
        if (err) throw err;
      })
    } else {
      await Promise.allSettled(results.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS.ebay}_${result.area}`)))
      sql = "UPDATE observers SET ebayObservedAt=? WHERE ebayUserId LIKE ?";
      pool.query(sql, [new Date(), `%${ebayUserId}%`], (err) => {
        if (err) throw err;
      });
    }
  } else {
    sql = "UPDATE observers SET ebayObservedAt=? WHERE ebayUserId LIKE ?";
    pool.query(sql, [new Date(), `%${ebayUserId}%`], (err) => {
      if (err) throw err;
    });
  }
}

// exports.checkKidizenSaledItemsAndDelist = async (userId, kzUsername) => {
//   const saledItems = await this.getSaledKidizenInventoryItems(userId, kzUsername);
//   let sql;
//   if (saledItems?.length > 0) {
//     sql = "SELECT inventoryId, area FROM kidizen_inventory WHERE listedId IN (?);"
//     const [results] = await promisePool.query(sql, [saledItems])
//     if (results.length === 0) {
//       sql = "UPDATE observers SET kzObservedAt=? WHERE kzUsername LIKE ?"
//       pool.query(sql, [new Date(), `%${kzUsername}%`], (err) => {
//         if (err) throw err;
//       })
//     } else {
//       await Promise.allSettled(results.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS_NOT_SUPPORT.kidizen}_${result.area}`)))
//       sql = "UPDATE observers SET kzObservedAt=? WHERE kzUsername LIKE ?";
//       pool.query(sql, [new Date(), `%${kzUsername}%`], (err) => {
//         if (err) throw err;
//       });
//     }
//   } else {
//     sql = "UPDATE observers SET kzObservedAt=? WHERE kzUsername LIKE ?";
//     pool.query(sql, [new Date(), `%${kzUsername}%`], (err) => {
//       if (err) throw err;
//     });
//   }
// }

exports.checkGrailedSaledItemsAndDelist = async (userId, gdUserId) => {
  const saledItems = await this.getSaledGrailedInventoryItems(userId, gdUserId);
  let sql;
  if (saledItems?.length > 0) {
    sql = "SELECT inventoryId, area FROM grailed_inventory WHERE listedId IN (?);"
    const [results] = await promisePool.query(sql, [saledItems])
    if (results.length === 0) {
      sql = "UPDATE observers SET gdObservedAt=? WHERE gdUserId LIKE ?"
      pool.query(sql, [new Date(), `%${gdUserId}%`], (err) => {
        if (err) throw err;
      })
    } else {
      await Promise.allSettled(results.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS.grailed}_${result.area}`)))
      sql = "UPDATE observers SET gdObservedAt=? WHERE gdUserId LIKE ?";
      pool.query(sql, [new Date(), `%${gdUserId}%`], (err) => {
        if (err) throw err;
      });
    }
  } else {
    sql = "UPDATE observers SET gdObservedAt=? WHERE gdUserId LIKE ?";
    pool.query(sql, [new Date(), `%${gdUserId}%`], (err) => {
      if (err) throw err;
    });
  }
}

// exports.checkVintedSaledItemsAndDelist = async (userId, vdUserId) => {
//   const saledItems = await this.getSaledVintedInventoryItems(userId, vdUserId);
//   let sql;
//   if (saledItems?.length > 0) {
//     sql = "SELECT inventoryId, area FROM vinted_inventory WHERE listedId IN (?);"
//     const [results] = await promisePool.query(sql, [saledItems])
//     if (results.length === 0) {
//       sql = "UPDATE observers SET vdObservedAt=? WHERE vdUserId LIKE ?"
//       pool.query(sql, [new Date(), `%${vdUserId}%`], (err) => {
//         if (err) throw err;
//       })
//     } else {
//       await Promise.allSettled(results.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS_NOT_SUPPORT.vinted}_${result.area}`)))
//       sql = 'UPDATE observers SET vdObservedAt=? WHERE vdUserId LIKE ?';
//       pool.query(sql, [new Date(), `%${vdUserId}%`], (err) => {
//         if (err) throw err;
//       });
//     }
//   } else {
//     sql = "UPDATE observers SET vdObservedAt=? WHERE vdUserId LIKE ?";
//     pool.query(sql, [new Date(), `%${vdUserId}%`], (err) => {
//       if (err) throw err;
//     });
//   }
// }

exports.checkWhatnotSaledItemsAndDelist = async (userId, wnUserId) => {
  try {
    const saledItems = await this.getSaledWhatnotInventoryItems(userId, wnUserId);
    let sql;
    if (saledItems?.length > 0) {
      const promises = saledItems.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS.whatnot}_${result.area}`, result.soldPrice));
      await Promise.allSettled(promises);
    } 
    sql = "UPDATE observers SET wnObservedAt=? WHERE wnUserId LIKE ?";
    pool.query(sql, [new Date(), `%${wnUserId}%`], (err) => {
      if (err) throw err;
    });
  } catch (e) {
    console.log("===== Exception in checkWhatnotSaledItemsAndDelist:", e);
    throw e;
  }
}

exports.checkEtsySaledItemsAndDelist = async (userId, etUserId) => {
  const saledItems = await this.getSaledEtsyInventoryItems(userId, etUserId);
  let sql;
  if (saledItems?.length > 0) {
    sql = "SELECT inventoryId, area FROM etsy_inventory WHERE listedId IN (?);"
    const [results] = await promisePool.query(sql, [saledItems])
    if (results.length === 0) {
      sql = "UPDATE observers SET etObservedAt=? WHERE etUserId LIKE ?"
      pool.query(sql, [new Date(), `%${etUserId}%`], (err) => {
        if (err) throw err;
      })
    } else {
      await Promise.allSettled(results.map(result => restAPIs.markAsSold(result.inventoryId, `${MARKETS.etsy}_${result.area}`)))
      sql = "UPDATE observers SET etObservedAt=? WHERE etUserId LIKE ?";
      pool.query(sql, [new Date(), `%${etUserId}%`], (err) => {
        if (err) throw err;
      });
    }
  } else {
    sql = "UPDATE observers SET etObservedAt=? WHERE etUserId LIKE ?";
    pool.query(sql, [new Date(), `%${etUserId}%`], (err) => {
      if (err) throw err;
    });
  }
}

// exports.checkShopifySaledItemsAndDelist = async (userId, shUserId) => {
//   const saledItems = await this.getSaledShopifyInventoryItems(userId, shUserId);
//   let sql;
//   if (saledItems?.length > 0) {
//     sql = "SELECT inventoryId, area FROM shopify_inventory WHERE listedId IN (?);"
//     const [results] = await promisePool.query(sql, [saledItems])
//     if (results.length === 0) {
//       sql = "UPDATE observers SET shObservedAt=? WHERE shUserId LIKE ?"
//       pool.query(sql, [new Date(), `%${shUserId}%`], (err) => {
//         if (err) throw err;
//       })
//     } else {
//       await Promise.allSettled(results.map(result => restAPIs.markAsSold(result.inventoryId,`${MARKETS_NOT_SUPPORT.shopify}_${result.area}`)))
//       sql = "UPDATE observers SET shObservedAt=? WHERE shUserId LIKE ?";
//       pool.query(sql, [new Date(), `%${shUserId}%`], (err) => {
//         if (err) throw err;
//       });
//     }
//   } else {
//     sql = "UPDATE observers SET shObservedAt=? WHERE shUserId LIKE ?";
//     pool.query(sql, [new Date(), `%${shUserId}%`], (err) => {
//       if (err) throw err;
//     });
//   }
// }

exports.getSaledPoshmarkInventoryItems = async (userId, pmUserId) => {
  try {
    // Step 1: Get listed Poshmark inventory items
    const sql = `SELECT pi.listedId, pi.inventoryId, pi.area FROM poshmark_inventory pi LEFT JOIN inventory inv ON pi.inventoryId = inv.id WHERE pi.userId = ? AND inv.status = ?;`;
    const [results] = await promisePool.query(sql, [userId, LISTING_STATUS.active]);
    if (!results.length) return [];

    // Step 2: Get sold Poshmark items via API
    const soldItems = await poshmarkAPIs.getPoshmarkSaledItems(pmUserId);
    if (!soldItems?.length) return [];

    // Step 3: Build a map for fast lookup
    const listedMap = new Map(results.filter(r => r.listedId).map(r => [r.listedId, { inventoryId: r.inventoryId, area: r.area }]));

    // Step 4: Match sold items to listed inventory
    const matched = soldItems.map(({ productId, soldPrice }) => {
      const item = listedMap.get(productId);
      if (item) {
        return {
          listedId: productId,
          inventoryId: item.inventoryId,
          area: item.area,
          soldPrice,
        };
      }
      return null;
    }).filter(Boolean);

    return matched;
  } catch (e) {
    utils.writeLog( '__PM_SalesObserverFailed', JSON.stringify({ pmUserId, method: 'getSaledPoshmarkInventoryItems' }) + ':' + e.message);
    console.error('===== Error in getSaledPoshmarkInventoryItems:', e);
    throw e;
  }
};

exports.getSaledMercariInventoryItems = (userId, mcrUserId) => {
  return new Promise((res) => {
    // Check if any mercari listed item in inventory
    let sql = 'SELECT mi.listedId FROM mercari_inventory mi LEFT JOIN inventory inv ON (mi.inventoryId=inv.id) WHERE mi.userId=? AND inv.status=?;';
    pool.query(sql, [userId, LISTING_STATUS.active], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }
      const saledItemIdsMCR = await mercariAPIs.getMercariSaledItems(mcrUserId);
      const saledItemIds = saledItemIdsMCR.map(item => `${item}`);
      if (saledItemIds?.length > 0) {
        // let saledInventoryItems = _.map(_.uniq(_.flatten(_.map(results, result => _.compact([result.itemId, result.mercariListedId])))), mercariListedId => {
        let saledInventoryItems = _.map(_.compact(_.map(results, result => result.listedId)), mercariListedId => {
          if (_.includes(saledItemIds, mercariListedId)) {
            return mercariListedId;
          } else {
            return null;
          }
        });
        saledInventoryItems = _.compact(saledInventoryItems);
        res(saledInventoryItems);
      } else {
        res([]);
      }
    });
  })
}

exports.getSaledDepopInventoryItems = (userId, dpUserId) => {
  return new Promise((res) => {
    // Check if depop listed any item in inventory
    let sql = 'SELECT di.listedId FROM depop_inventory di LEFT JOIN inventory inv ON (di.inventoryId=inv.id) WHERE di.userId=? AND inv.status=?;';
    pool.query(sql, [userId, LISTING_STATUS.active], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }
      
      const saledItemIdsDP = await depopAPIs.getDepopSaledItems(dpUserId, userId);
      // Extract product IDs from sale objects (each sale has productIds array)
      const saledItemIds = _.flatten(saledItemIdsDP.map(sale => sale.productIds || [])).map(id => `${id}`);
      if (saledItemIds?.length > 0) {
        // let saledInventoryItems = _.map(_.uniq(_.flatten(_.map(results, result => _.compact([result.itemId, result.depopListedId])))), depopListedId => {
        let saledInventoryItems = _.map(_.compact(_.map(results, result => result.listedId)), depopListedId => {
          if (_.includes(saledItemIds, depopListedId)) {
            return depopListedId;
          } else {
            return null;
          }
        });
        saledInventoryItems = _.compact(saledInventoryItems);
        res(saledInventoryItems);
      } else {
        res([]);
      }
    });
  })
}

exports.getSaledEbayInventoryItems = (userId, ebayUserId) => {
  return new Promise((res) => {
    // Check if ebay listed any item in inventory
    let sql = 'SELECT ei.listedId FROM ebay_inventory ei LEFT JOIN inventory inv ON (ei.inventoryId=inv.id) WHERE ei.userId=? AND inv.status=?;';
    pool.query(sql, [userId, LISTING_STATUS.active], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }

      const saledItemIdsEB = await ebayAPIs.getEbaySaledItems(userId, ebayUserId);
      const saledItemIds = saledItemIdsEB.map(item => `${item}`);
      if (saledItemIds?.length > 0) {
        // let saledInventoryItems = _.map(_.uniq(_.flatten(_.map(results, result => _.compact([result.itemId, result.ebayListedId])))), ebayListedId => {
        let saledInventoryItems = _.map(_.compact(_.map(results, result => result.listedId)), ebayListedId => {
          if (_.includes(saledItemIds, ebayListedId)) {
            return ebayListedId;
          } else {
            return null;
          }
        })
        saledInventoryItems = _.compact(saledInventoryItems);
        res(saledInventoryItems);
      } else {
        res([]);
      }
    })
  })
}

exports.getSaledKidizenInventoryItems = (userId, kzUsername) => {
  return new Promise((res) => {
    // Check if kidizen listed any item in inventory
    let sql = 'SELECT ki.listedId FROM kidizen_inventory ki LEFT JOIN inventory inv ON (ki.inventoryId=inv.id) WHERE ki.userId=? AND inv.status=?;';
    pool.query(sql, [userId, LISTING_STATUS.active], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }

      const saledItemIdsKD = await kidizenAPIs.getKidizenSaledItems(kzUsername);
      const saledItemIds = saledItemIdsKD.map(item => `${item}`);
      if (saledItemIds?.length > 0) {
        let saledInventoryItems = _.map(_.compact(_.map(results, result => result.listedId)), kidizenListedId => {
          if (_.includes(saledItemIds, kidizenListedId)) {
            return kidizenListedId;
          } else {
            return null;
          }
        })
        saledInventoryItems = _.compact(saledInventoryItems);
        res(saledInventoryItems);
      } else {
        res([]);
      }
    })
  })
}

exports.getSaledGrailedInventoryItems = (userId, gdUserId) => {
  return new Promise((res) => {
    // Check if grailed listed any item in inventory
    let sql = 'SELECT gi.listedId FROM grailed_inventory gi LEFT JOIN inventory inv ON (gi.inventoryId=inv.id) WHERE gi.userId=? AND inv.status=?;';
    pool.query(sql, [userId, LISTING_STATUS.active], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }

      const saledItemIdsGD = await grailedAPIs.getGrailedSaledItems(gdUserId);
      const saledItemIds = saledItemIdsGD.map(item => `${item}`);
      if (saledItemIds?.length > 0) {
        let saledInventoryItems = _.map(_.compact(_.map(results, result => result.listedId)), grailedListedId => {
          if (_.includes(saledItemIds, grailedListedId)) {
            return grailedListedId;
          } else {
            return null;
          }
        })
        saledInventoryItems = _.compact(saledInventoryItems);
        res(saledInventoryItems);
      } else {
        res([]);
      }
    })
  })
}

exports.getSaledVintedInventoryItems = (userId, vdUserId) => {
  return new Promise((res) => {
    // Check if vinted listed any item in inventory
    let sql = 'SELECT vi.listedId FROM vinted_inventory vi LEFT JOIN inventory inv ON (vi.inventoryId=inv.id) WHERE vi.userId=? AND inv.status=?;';
    pool.query(sql, [userId, LISTING_STATUS.active], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }

      const saledItemIdsVD = await vintedAPIs.getVintedSaledItems(vdUserId);
      const saledItemIds = saledItemIdsVD.map(item => `${item}`);
      if (saledItemIds?.length > 0) {
        let saledInventoryItems = _.map(_.compact(_.map(results, result => result.listedId)), vintedListedId => {
          if (_.includes(saledItemIds, vintedListedId)) {
            return vintedListedId;
          } else {
            return null;
          }
        })
        saledInventoryItems = _.compact(saledInventoryItems);
        res(saledInventoryItems);
      } else {
        res([]);
      }
    })
  })
}

exports.getSaledWhatnotInventoryItems = async (userId, wnUserId) => {
  try {
    // Step 1: Get listed Whatnot inventory items
    const sql = `SELECT wi.listedId, wi.inventoryId, wi.area FROM whatnot_inventory wi LEFT JOIN inventory inv ON (wi.inventoryId = inv.id) WHERE wi.userId = ? AND inv.status = ?;`;
    const [results] = await promisePool.query(sql, [userId, LISTING_STATUS.active]);
    if (!results.length) return [];

    // Step 2: Get sold Whatnot items via API
    const soldItems = await whatnotAPIs.getWhatnotSaledItems(wnUserId);
    if (!soldItems?.length) return [];

    // Step 3: Build a map for fast lookup
    const listedMap = new Map(results.filter(r => r.listedId).map(r => [r.listedId, { inventoryId: r.inventoryId, area: r.area }]));

    // Step 4: Match sold items to listed inventory
    const matched = soldItems.map(({ listedId, soldPrice }) => {
      const item = listedMap.get(listedId);
      if (item) {
        return {
          listedId: listedId,
          inventoryId: item.inventoryId,
          area: item.area,
          soldPrice,
        };
      }
      return null;
    }).filter(Boolean);

    return matched;
  } catch (e) {
    // utils.writeLog( '__WN_SalesObserverFailed', JSON.stringify({ wnUserId, method: 'getSaledWhatnotInventoryItems' }) + ':' + e.message);
    console.error('===== Error in getSaledWhatnotInventoryItems:', e);
    throw e;
  }
};

exports.getSaledEtsyInventoryItems = (userId, etUserId) => {
  return new Promise((res) => {
    // Check if etsy listed any item in inventory
    let sql = 'SELECT ei.listedId FROM etsy_inventory ei LEFT JOIN inventory inv ON (ei.inventoryId=inv.id) WHERE ei.userId=? AND inv.status=?;';
    pool.query(sql, [userId, LISTING_STATUS.active], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }

      const saledItemIdsEt1 = await etsyAPIs.getEtsySaledItems(etUserId);
      const saledItemIdsEt2 = await etsyAPIs.getEtsySaledItemsWithOrder(etUserId);
      const saledItemIdsEt = _.uniq([...saledItemIdsEt1, ...saledItemIdsEt2]);
      const saledItemIds = saledItemIdsEt.map(item => `${item}`);
      if (saledItemIds?.length > 0) {
        let saledInventoryItems = _.map(_.compact(_.map(results, result => result.listedId)), etsyListedId => {
          if (_.includes(saledItemIds, etsyListedId)) {
            return etsyListedId;
          } else {
            return null;
          }
        })
        saledInventoryItems = _.compact(saledInventoryItems);
        res(saledInventoryItems);
      } else {
        res([]);
      }
    })
  })
}

exports.getSaledShopifyInventoryItems = (userId, shUserId) => {
  return new Promise((res) => {
    // Check if shopify listed any item in inventory
    let sql = 'SELECT si.listedId FROM shopify_inventory si LEFT JOIN inventory inv ON (si.inventoryId=inv.id) WHERE si.userId=? AND inv.status=?;';
    pool.query(sql, [userId, LISTING_STATUS.active], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }

      const saledItemIdsEt = await shopifyAPIs.getShopifySaledItems(shUserId);
      const saledItemIds = saledItemIdsEt.map(item => `${item}`);
      if (saledItemIds?.length > 0) {
        let saledInventoryItems = _.map(_.compact(_.map(results, result => result.listedId)), shopifyListedId => {
          if (_.includes(saledItemIds, shopifyListedId)) {
            return shopifyListedId;
          } else {
            return null;
          }
        })
        saledInventoryItems = _.compact(saledInventoryItems);
        res(saledInventoryItems);
      } else {
        res([]);
      }
    })
  })
}

exports.runTrialObserver = () => {
  schedule.scheduleJob("0 0 * * *", () => {
    const sql = 'UPDATE users SET isTrial=0 WHERE isTrial=1 AND createdAt <= CURRENT_DATE() - INTERVAL 30 DAY; '
    pool.query(sql, (err) => {
      if (err) throw err;
    });
  })
}

exports.scheduleRefreshDepopListings = () => {
  const helperFunction = (userId, refresherSpeed, depopUserId, depopUsername) => {
    let sql = "SELECT di.inventoryId, di.data, di.listedId, di.depopSlug, di.area, i.photos FROM depop_inventory di JOIN inventory i ON i.id = di.inventoryId WHERE di.userId=?"
    pool.query(sql, [userId], async(err, results) => {
      if(err) throw err
      if(results.length === 0) return
      const depopRefreshserFile = `public/depopRefresher/${depopUsername}.json`
      const fileData = await utils.readJsonFromFile(depopRefreshserFile, `DP_${depopUsername}`, "scheduleRefreshDepopListings")
      let offset = 0
      const currentDateString = utils.getESTDateString()
      if(fileData && fileData.date >= currentDateString && fileData.index) offset = fileData.index
      let totalHours = 12
      if(refresherSpeed === "medium") totalHours = 6
      if(refresherSpeed === "fast") totalHours = 3
      const waitTimeInMilliSec = (totalHours * 3600 * 100) / (results.length - offset)
      for(let i = offset; i < results.length; i++) {
        const {data, listedId, depopSlug, inventoryId, area, photos} = results[i]
        if(!data || !depopSlug || !inventoryId || !photos) continue
       
        const invDir = 'public/assets/inventory/' + inventoryId;
        let s3Keys = photos?.split(",")?.map((s3Key) => s3Key)

        const downloadPromises = s3Keys.map(s3Key => {
          return new Promise(async (res, rej) => {
            let fileName = s3Key.replace(".jpg", "") + "_square.jpg";
            const signedUrl = await utils.getS3SignedUrl(`${process.env.SERVER_ID}/${process.env.S3_ENV}/inventory/${inventoryId}/${s3Key}`); 
            axios.get(signedUrl).then(async () => {
              try {
                await utils.downloadFile(signedUrl, invDir, fileName)
                const filePath = invDir + '/' + fileName;
                  res(filePath);
              } catch (e) {
                rej(e);
              }
            }).catch((e) => rej(e))
          })
        })
        try {
          await Promise.all(downloadPromises);
          const {description, categories, brandCond, enhances, locationShipping} = JSON.parse(data)
          const payload = {description, ...categories, ...brandCond, ...enhances, ...locationShipping}
          await depopAPIs.depopRefresher(depopUserId, depopUsername, s3Keys, inventoryId, listedId, depopSlug, payload)
        } catch (e) {
          console.log("Error in scheduleRefreshDepopListings: " + e)
        } finally {
          fs.rm(invDir, { recursive: true, force: true });
          utils.writeJsonToFile(depopRefreshserFile, {index: i+1, date: currentDateString}, `DP_${depopUsername}`, "scheduleRefreshDepopListings")
          await utils.waitInMilliSec(waitTimeInMilliSec)
        }
      }
    })
  }

  const callerFunction = () => {
    let sql = "SELECT userId, refresherSpeed, dpUserId, username FROM depop_accounts WHERE refresherEnabled=1;"
    pool.query(sql, [], async (err, results) => {
      if(err) throw err
      if(results.length === 0) return
      for(const result of results){
        const {userId, refresherSpeed, dpUserId, username} = result
        helperFunction(userId, refresherSpeed, dpUserId, username)
        await utils.waitInMilliSec(500)
      }
    })
  }
  
  const hour = new Date().getHours()
  if(hour >= 12) callerFunction()
  else {
    schedule.scheduleJob("0 12 * * *", () => {
      callerFunction()
    })
  }
}

exports.scheduleUpdatePoshmarkCatalog = () => {
  schedule.scheduleJob("0 5 * * *", () => {
    const sql = 'SELECT pmUserId, area FROM poshmark_accounts WHERE isExpired=0 AND area=? ORDER BY createdAt DESC LIMIT 1;' + 
                'SELECT pmUserId, area FROM poshmark_accounts WHERE isExpired=0 AND area=? ORDER BY createdAt DESC LIMIT 1;'
    pool.query(sql, ['us', 'ca'], (err, results) => {
      if (err) throw err;
      results.forEach(result => {
        if (result.length > 0) {
          const { pmUserId, area } = result[0];
          poshmarkAPIs.getPoshmarkCatalogV2(pmUserId, area).then(async res => {
            if (res) {
              await utils.writeJsonToFile(`poshmark_apis/poshmark-catalog-${area}.json`, res, null, null);
            }
          });

          poshmarkAPIs.getPoshmarkCatalogDisplay(area).then(async res => {
            if (res) {
              await utils.writeJsonToFile(`poshmark_apis/poshmark-catalog-display-${area}.json`, res, null, null);
            }
          })
        }
      })
    });
  })
}

exports.scheduleUpdateDepopAttributes = () => {
  schedule.scheduleJob("10 5 * * *", () => {
    depopAPIs.getDepopProductAttributes().then(async res => {
      if (res) {
        await utils.writeJsonToFile('depop_apis/depop-product-attributes.json', res, null, null);
      }
    });
    
    depopAPIs.getDepopCategories().then(async res => {
      if (res) {
        await utils.writeJsonToFile('depop_apis/depop-categories.json', res, null, null);
      }
    });
  });
}

exports.scheduleUpdateGrailedCategories = () => {
  schedule.scheduleJob("20 5 * * *", () => {
    const sql = 'SELECT userId, country, cookie, gdUserId FROM grailed_accounts WHERE isExpired=0 ORDER BY createdAt DESC LIMIT 1'
    pool.query(sql, (err, results) => {
      if (err) throw err;
      if (results.length > 0) {
        const { userId, country, cookie, gdUserId } = results[0];
        grailedAPIs.getGrailedCategories(userId, country, cookie, gdUserId).then(async res => {
          if (res) {
            await utils.writeJsonToFile('grailed_apis/grailed-categories.json', res, null, null);
          }
        })
      }
    });
  });
}

exports.scheduleUpdateKidizenCategories = () => {
  schedule.scheduleJob("25 5 * * *", () => {
    const sql = 'SELECT token FROM kidizen_accounts WHERE isExpired=0 ORDER BY createdAt DESC LIMIT 1';
    pool.query(sql, async (err, results) => {
      if (err) throw err;
      if (results.length > 0) {
        const { token } = results[0];
        const httpsAgent = await utils.getRandomProxyAgent('US');
        kidizenAPIs.getKidizenCategories(httpsAgent, token).then(async res => {
          if(res) {
            await utils.writeJsonToFile('kidizen_apis/kidizen-categories.json', res, null, null);
          } else {
            console.error("Failed to get Kidizen Categories in schedule");
          }
        }).catch(() => {});
      }
    });
  });
}

exports.scheduleUpdateVintedAttributes = () => {
  schedule.scheduleJob("30 5 * * *", () => {
    const sql = 'SELECT vdUserId, country FROM vinted_accounts WHERE isExpired=0 AND country=? ORDER BY createdAt DESC LIMIT 1;' + 
                  'SELECT vdUserId, country FROM vinted_accounts WHERE isExpired=0 AND country=? ORDER BY createdAt DESC LIMIT 1;'
    pool.query(sql, ['us', 'gb'], (err, results) => {
      if (err) throw err;
      results.forEach(result => {
        if (result.length > 0) {
          const { vdUserId, country } = result[0];
          vintedAPIs.getVintedCategories(vdUserId).then(res => {
            if (res) {
              utils.writeJsonToFile(`vinted_apis/vinted-categories-${country}.json`, res, null, null);
            }
          });
          vintedAPIs.getVintedBrands(vdUserId).then(res => {
            if (res) {
              utils.writeJsonToFile(`vinted_apis/vinted-brands-${country}.json`, res, null, null);
            }
          })
          vintedAPIs.getVintedColors(vdUserId).then(res => {
            if (res) {
              utils.writeJsonToFile(`vinted_apis/vinted-colors-${country}.json`, res, null, null);
            }
          })
          vintedAPIs.getVintedVideoGameRatings(vdUserId).then(res => {
            if (res) {
              utils.writeJsonToFile(`vinted_apis/vinted-video-game-ratings-${country}.json`, res, null, null);
            }
          })
        }
      })
    });
  });
}

exports.continueCrosslistings = () => {
  let sql = 'SELECT pl.userId, pl.inventoryId, pl.publishType, pl.targetMarkets, pl.successMarkets, pl.failedMarkets, inv.photos FROM publish_logs pl LEFT JOIN inventory inv ' + 
            'ON (pl.inventoryId=inv.id) WHERE pl.isPublishing=1 AND pl.finishedAt IS NULL';
  pool.query(sql, (err, results) => {
    if (err) throw err;
    if (results.length === 0) return;
    results.forEach(async result => {
      let { userId, inventoryId, publishType, targetMarkets, successMarkets, failedMarkets } = result;
      targetMarkets = targetMarkets ? JSON.parse(targetMarkets) : [];
      successMarkets = successMarkets ? JSON.parse(successMarkets) : [];
      failedMarkets = failedMarkets ? JSON.parse(failedMarkets) : [];
      failedMarkets = failedMarkets.map(m => m.market);
      const workedMarkets = _.uniq([...successMarkets, ...failedMarkets]);
      let notWorkedMarkets = targetMarkets.filter(tM => !workedMarkets.includes(tM));
      let index = 0;
      while(index < notWorkedMarkets.length) {
        const [marketName, area] = _.split(notWorkedMarkets[index], '_');
        const tableName = marketName.toLowerCase() + '_inventory';
        const [marketInvenData] = await promisePool.query(`SELECT listedId FROM ${tableName} WHERE inventoryId=? AND area=?`, [inventoryId, area])
        const isAlreadyPublished = !!marketInvenData[0]?.listedId;
        if (isAlreadyPublished) {
          workedMarkets.push(notWorkedMarkets[index]);
          successMarkets.push(notWorkedMarkets[index]);
        }
        index ++;
      }
      notWorkedMarkets = targetMarkets.filter(tM => !workedMarkets.includes(tM));
      if (notWorkedMarkets.length === 0) {
        sql = 'UPDATE publish_logs SET isPublishing=0, successMarkets=? WHERE inventoryId=?; UPDATE inventory SET isPublishing=0, isCounted=1 WHERE id=?;'
        pool.query(sql, [JSON.stringify(_.uniq(successMarkets)), inventoryId, inventoryId]);
      } else if (notWorkedMarkets?.length > 0) {
        // Check if assets downloaded
        // If not, download again
        const assetsPath = 'public/assets/inventory/' + inventoryId;
        let fileNames = [];
        if (!(await fs.exists(assetsPath))) {
          const { photos } = result;
          const s3Keys = _.split(photos, ',').map(pName => `${process.env.SERVER_ID}/prod/inventory/${inventoryId}/${pName}`);
          const downloadPromises = s3Keys.map(s3Key => {
            return new Promise(async (res, rej) => {
              let fileName = _.last(_.split(s3Key, '/'));
              const signedUrl = await utils.getS3SignedUrl(s3Key); 
              try {
                await utils.downloadFile(signedUrl, assetsPath, fileName)
                const fileExt = _.last(_.split(fileName, "."));
                if (VIDEO_EXTENSIONS.includes(fileExt)) {
                  return res(fileName);
                }
                const filePath = assetsPath + '/' + fileName;
                const resizedFN = await utils.resizeImage(filePath, 1024);
                res(resizedFN);
              } catch (e) {
                rej(e);
              }
            })
          })
          const downloadResults = await Promise.allSettled(downloadPromises);
          downloadResults.forEach(dR => {
            if (dR.status === 'fulfilled') {
              fileNames.push(dR.value);
            }
          });
        } else {
          const { photos } = result;
          fileNames = _.split(photos, ',');
        }
        
        notWorkedMarkets.forEach(async nWM => {
          const [marketName, area] = _.split(nWM , '_');
          let [marketInvenData, marketUserId] = await Promise.all([restAPIs.loadMarketInventory(inventoryId, marketName, area), utils.getMarketUserId(userId, marketName, area)]);
          if (marketInvenData?.data && marketInvenData?.data !== "{}") {
            marketInvenData = JSON.parse(marketInvenData.data);
            if (marketName === MARKETS.poshmark) {
              const pmUserId = marketUserId;
              try {
                const { data: draftData, xsrf } = await poshmarkAPIs.createPoshmarkListingDraft(pmUserId);
                const postPayload = utils.getPoshmarkPublishPayloadFromData(marketInvenData);
                const params = { 
                  assets: fileNames,
                  userId, 
                  pmUserId, 
                  inventoryId, 
                  xsrfToken: xsrf, 
                  postId: draftData.id, 
                  postPayload, 
                  area,
                  publishType
                }
                await poshmarkAPIs.publishOnPoshmark(params);
                utils.updatePublishLog(inventoryId, nWM, null);
              } catch (e) {
                utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
              }
            } else if (marketName === MARKETS.mercari) {
              const postPayload = utils.getMercariPublishPayloadFromData(marketInvenData);
              if (postPayload) {
                const params = { 
                  userId, 
                  assets: fileNames, 
                  mcrUserId: marketUserId, 
                  inventoryId, 
                  postPayload, 
                  area,
                  publishType
                }
                mercariAPIs.publishOnMercari(params).then(() => {
                  utils.updatePublishLog(inventoryId, nWM, null);
                }).catch(e => {
                  utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
                })
              } else {
                utils.updatePublishLog(inventoryId, null, { reason: Strings.errRetry, market: nWM });
              }
            } else if (marketName === MARKETS.depop) {
              const postPayload = utils.getDepopPublishPayloadFromData(marketInvenData);
              const params = { 
                userId, 
                depopUserId: marketUserId, 
                assets: fileNames, 
                inventoryId, 
                postPayload, 
                area,
                publishType
              }
              depopAPIs.publishOnDepop(params).then(() => {
                utils.updatePublishLog(inventoryId, nWM, null);
              }).catch(e => {
                utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
              })
            } else if (marketName === MARKETS.ebay) {
              const postPayload = utils.getEbayPublishPayloadFromData(marketInvenData);
              const params = { 
                userId, 
                ebayUserId: marketUserId,
                inventoryId,
                assets: fileNames, 
                area,
                publishType,
                ...postPayload
              }
              ebayAPIs.publishOnEbayTraditional(params).then(result => {
                const { success, message } = result;
                if (success) {
                  utils.updatePublishLog(inventoryId, nWM, null);
                } else {
                  utils.updatePublishLog(inventoryId, null, { reason: message, market: nWM });
                }
              }).catch(e => {
                utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
              })
            } else if (marketName === MARKETS.grailed) {
              const postPayload = utils.getGrailedPublishPayloadFromData(marketInvenData);
              const params = {
                userId, 
                gdUserId: marketUserId, 
                postPayload, 
                assets: fileNames, 
                inventoryId, 
                area,
                publishType
              }
              grailedAPIs.publishOnGrailed(params).then(() => {
                utils.updatePublishLog(inventoryId, nWM, null);
              }).catch(e => {
                utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
              })
            // } else if (marketName === MARKETS_NOT_SUPPORT.vinted) {
            //   const postPayload = utils.getVintedPublishPayloadFromData(area, marketInvenData);
            //   const params = { 
            //     userId, 
            //     vdUserId: marketUserId, 
            //     postPayload, 
            //     assets: fileNames, 
            //     inventoryId, 
            //     area,
            //     publishType
            //   }
            //   vintedAPIs.publishOnVinted(params).then(() => {
            //     utils.updatePublishLog(inventoryId, nWM, null);
            //   }).catch(e => {
            //     utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
            //   })
            } else if (marketName === MARKETS.etsy) {
              const postPayload = utils.getEtsyPublishPayloadFromData(marketInvenData);
              const params = { 
                userId, 
                etUserId: marketUserId, 
                postPayload, 
                assets: fileNames, 
                inventoryId, 
                area,
                publishType
              }
              etsyAPIs.publishOnEtsy(params).then(() => {
                utils.updatePublishLog(inventoryId, nWM, null);
              }).catch(e => {
                utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
              })
            // } else if (marketName === MARKETS_NOT_SUPPORT.shopify) {
            //   const postPayload = utils.getShopifyPublishPayloadFromData(marketInvenData);
            //   const params = { 
            //     userId, 
            //     shUserId: marketUserId, 
            //     postPayload, 
            //     assets: fileNames, 
            //     inventoryId, 
            //     area,
            //     publishType
            //   }
            //   shopifyAPIs.publishOnShopify(params).then(() => {
            //     utils.updatePublishLog(inventoryId, nWM, null);
            //   }).catch(e => {
            //     console.log(e);
            //     utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
            //   })
            } else if (marketName === MARKETS.whatnot) {
              const variables = utils.getWhatnotPublishVariablesFromData(marketInvenData);
              const params = {
                userId,
                wnUserId: marketUserId,
                variables,
                assets: fileNames,
                inventoryId,
                area,
                sessionId: marketInvenData.sessionId,
                viewId: marketInvenData.viewId,
                publishType
              }
              whatnotAPIs.publishOnWhatnot(params).then(() => {
                utils.updatePublishLog(inventoryId, nWM, null);
              }).catch(e => {
                utils.updatePublishLog(inventoryId, null, { reason: e.message, market: nWM });
              });
            }
          } else {
            utils.updatePublishLog(inventoryId, null, { market: nWM, reason: Strings.inventoryDataNotFound })
          }
        })
      }
    });
  })
}

exports.scheduleUpdateCurrencyExchangeRate = () => {
  schedule.scheduleJob("0 5 * * *", () => {
      console.log("Get Currency Exhange Rate started");
      const apiKey = process.env.FREE_CURRENCY_API_TOEKN;
      let exchangeData, sql;
      let url = `https://api.currencyapi.com/v3/latest?apikey=${apiKey}&base_currency=USD&currencies=CAD,GBP`;
      axios.get(url).then((response) => {
        exchangeData = response.data?.data;
        const USD2CAD = exchangeData?.CAD?.value ?? 1.0;
        const USD2GBP = exchangeData?.GBP?.value ?? 1.0;
        const CAD2USD = 1.0 / USD2CAD; 
        const CAD2GBP = USD2GBP / USD2CAD ;
        const GBP2USD = 1.0 / USD2GBP; 
        const GBP2CAD = 1.0 / CAD2GBP; 
        sql = `UPDATE currency_exchange_rate SET USD=1, CAD=${USD2CAD}, GBP=${USD2GBP} WHERE baseCurrency="USD";`
        sql += `UPDATE currency_exchange_rate SET USD=${CAD2USD}, CAD=1, GBP=${CAD2GBP} WHERE baseCurrency="CAD";`
        sql += `UPDATE currency_exchange_rate SET USD=${GBP2USD}, CAD=${GBP2CAD}, GBP=1 WHERE baseCurrency="GBP";`
        pool.query(sql, (err) => {
          if (err) throw err;
        })
      }).catch((e) => {console.log("Exception to get currency exchange Rate:", e.message)})
    });
}

exports.runPoshmarkDelist = async () => {
  const maxRetry = 3;
  while(true) {
    const startTime = Date.now();
    try {
      const now = new Date();
      let sql = 'SELECT * FROM poshmark_delist WHERE delistAt<=? AND delisted=0 AND retryCount<? ORDER BY delistAt'
      const [results] = await promisePool.query(sql, [now, maxRetry]);

      await Bluebird.map(results, async (result) => {
        const { inventoryId, userId, title, area, retryCount } = result;
        try {
          await poshmarkAPIs.delistItemOnPoshmark(inventoryId, area, 'sold');
          sql = `UPDATE poshmark_delist SET delisted=1, delistInfo=? WHERE inventoryId=? AND area=?`;
          await promisePool.query(sql, [`delisted: ${new Date().toISOString()}`, inventoryId, area]);
        } catch(e) {
          console.log("===== Delist failed on poshmark inventoryId:", inventoryId, e); 

          const baseTime = new Date(); 
          const minDelay = POSHMARK_DELIST_DELAY.minDelay * 60 * 1000;
          const maxDelay = POSHMARK_DELIST_DELAY.maxDelay * 60 * 1000;
          const delay = minDelay + Math.random() * (maxDelay - minDelay);
          const delistRetryAt = new Date(baseTime.getTime() + delay);
          
          let sqlParams = [];
          sql = `UPDATE poshmark_inventory SET delistStatus=? WHERE inventoryId=? AND area=?;`;
          sqlParams.push([e.message, inventoryId, area]);
          sql += `UPDATE poshmark_delist SET delistInfo=?, retryCount=?, delistAt=? WHERE inventoryId=? AND area=?;`
          
          if (retryCount === (maxRetry - 1) || e.message === Strings.invItemNotFound || e.message === 'NotFoundError') {
            sqlParams.push([`delist failed: ${baseTime.toISOString()} - error:${e.message}`, maxRetry, baseTime, inventoryId, area]);
            const invsql = 'SELECT delistFailedMarkets, delistScheduledMarkets FROM inventory WHERE id=?'
            const [inventoryData] = await promisePool.query(invsql, [inventoryId]);
            if (inventoryData.length > 0 ) {
              let { delistFailedMarkets, delistScheduledMarkets } = inventoryData[0];
              let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
              let arrDelistScheduledMarkets = delistScheduledMarkets ? JSON.parse(delistScheduledMarkets) : [];
              arrDelistFailedMarkets.push(`${MARKETS.poshmark}_${area}`);
              arrDelistScheduledMarkets = arrDelistScheduledMarkets.filter(item=> item !== `${MARKETS.poshmark}_${area}`);
              sql += `UPDATE inventory SET delistFailedMarkets=?, delistScheduledMarkets=? WHERE id=?;`
              sqlParams.push([JSON.stringify(arrDelistFailedMarkets), JSON.stringify(arrDelistScheduledMarkets), inventoryId]);
            }
            
            if (e.message !== 'NotFoundError' && e.message !== Strings.invItemNotFound) {
              console.log("===== Send poshmark push notification: ", e.message);
              const fcmTitle = `${Strings.markAsSold} on ${MARKETS.poshmark} ${area.toUpperCase()}`
              const fcmBody = Strings.delistFailedPM + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
              utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
            }
          } else {
            sqlParams.push([`delist failed: ${baseTime.toISOString()} - error:${e.message}`, retryCount + 1, delistRetryAt, inventoryId, area]);
          }
          await promisePool.query(sql, _.flatten(sqlParams));
        }
      }, { concurrency: 3 })
    } catch (e) {
      console.error("===== Exeption in runPoshmarkDelist:", e)
    } finally {
      const endTime = Date.now();
      if ((endTime - startTime) < 1 * 60 * 1000) {  // 1 mins
        await utils.waitInMilliSec(1 * 60 * 1000 - (endTime - startTime))
      }
    }
  }
}

exports.runMarketItemsValidation = async () => {
  while(true) {
    let sql = 'SELECT u.id AS userId FROM users u LEFT JOIN subscriptions s ON (u.id=s.userId) WHERE u.isTrial=1 OR u.isTester=1 OR (s.subscriptionType IN (?) AND s.status=?)'
    let [userIds] = await promisePool.query(sql, [DELIST_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);
    if (userIds.length === 0) {
      await utils.waitInMilliSec(1000 * 60 * 60);
      continue;
    };
    const startTime = Date.now();
    userIds = _.shuffle(_.uniqBy(userIds, 'userId'));
    let userIdIndex = 0;
    while(userIdIndex < userIds.length) {
      const { userId } = userIds[userIdIndex];
      const marketInventories = Object.keys(MARKETS).map(market => `${market}_inventory`);
      const queries = marketInventories.map(marketInventory => {
        if (marketInventory === 'shopify_inventory') {
          const market = marketInventory.split("_")[0]
          return `SELECT ${market}Slug, area FROM ${market}_inventory pi LEFT JOIN inventory i ON pi.userId=${userId} AND ${market}Slug IS NOT NULL AND existing=1 AND pi.createdAt <= NOW() - INTERVAL 1 HOUR AND i.status='active'`
        } else {
          return `SELECT pi.userId, pi.listedId, pi.area, pi.inventoryId FROM ${marketInventory} pi LEFT JOIN inventory i ON pi.inventoryId=i.id WHERE pi.userId=${userId} AND listedId IS NOT NULL AND existing=1 AND pi.createdAt <= NOW() - INTERVAL 1 HOUR AND i.status='active'`
        }
      });
      let [marketListedIds] = await promisePool.query(_.join(queries, ';'))
      let index = 0; 
      while(index < marketListedIds.length) {
        let listedIdsArr = null;
        if (marketInventories[index].includes(_.toLower(MARKETS_NOT_SUPPORT.shopify)) === 8) {
          // Shopify
          listedIdsArr = _.filter(marketListedIds[index], m => !!m.shopifySlug);
        } else {
          listedIdsArr = _.filter(marketListedIds[index], m => !!m.listedId);
        }
        if (marketInventories[index].includes(_.toLower(MARKETS.poshmark))) {
          await this.runPoshmarkItemsValidation([...listedIdsArr], userId);
        } else if (marketInventories[index].includes(_.toLower(MARKETS.mercari))) {
          await this.runMercariItemsValidation([...listedIdsArr], userId);
        } else if (marketInventories[index].includes(_.toLower(MARKETS.depop))) {
          await this.runDepopItemsValidation([...listedIdsArr], userId);
        } else if (marketInventories[index].includes(_.toLower(MARKETS.ebay))) {
          await this.runEbayItemsValidation([...listedIdsArr], userId);
        } else if (marketInventories[index].includes(_.toLower(MARKETS.grailed))) {
          await this.runGrailedItemsValidation([...listedIdsArr], userId);
        } else if (marketInventories[index].includes(_.toLower(MARKETS.etsy))) {
          await this.runEtsyItemsValidation([...listedIdsArr], userId);
        } else if (marketInventories[index].includes(_.toLower(MARKETS.whatnot))) {
          await this.runWhatnotItemsValidation([...listedIdsArr], userId);
        }
        listedIdsArr = null;
        index ++;
      }
      marketListedIds = null;
      userIdIndex ++;
    }
    userIds = null;
    console.log("Run market item validation ended: ", new Date());
    const endTime = Date.now();
    if ((endTime - startTime) < 1000 * 60 * 60) {
      await utils.waitInMilliSec(1000 * 60 * 60 - (endTime - startTime))
    }
  } 
}

exports.runPoshmarkItemsValidation = async (listedIdsArr, userId) => {
  // Poshmark
  try {
    const results = await Bluebird.map(listedIdsArr, ({ listedId, area, inventoryId }) => {
      return poshmarkAPIs.isInvalidListingId(listedId, area, userId, inventoryId)
    }, { concurrency: 20 });
    const queryArr = [];
    const queryParams = [];
    results.forEach((result, i) => {
      const { isInvalid, itemId, status } = result || {};
      if (isInvalid) {
        queryArr.push('UPDATE poshmark_inventory SET existing=0 WHERE listedId=?')
        queryParams.push([itemId]);
        try {
          utils.writeLog('__PM_InvalidItems', JSON.stringify({ userId, listingId: itemId, status: status || 'Invalid' }), 'date').catch(() => {});
        } catch (e) {}
      }
    })
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
    utils.writeLog('PM_ValidationCheck', `Checked Validation for ${results.length} items for userId: ${userId}`, 'date').catch(() => {});
  } catch (e) {} finally {
    listedIdsArr = null;
  }
}

exports.runMercariItemsValidation = async (listedIdsArr, userId) => {
  // Mercari
  try {
    const accessToken =  await mercariAPIs.getBasicAccessToken();
    let results = await Bluebird.map(listedIdsArr, ({ listedId, area }) => {
      return mercariAPIs.isInvalidListingId(listedId, area, accessToken);
    }, { concurrency: 20 })
    const queryArr = [];
    const queryParams = [];
    results.forEach(result => {
      const { isInvalid, itemId, status } = result;
      if (isInvalid) {
        queryArr.push(`UPDATE mercari_inventory SET existing=0 WHERE listedId=?`)
        queryParams.push([itemId]);
        // Log invalid item
        try {
          utils.writeLog('__MCR_InvalidItems', JSON.stringify({ userId, listingId: itemId, status: status || 'Invalid' }), 'date').catch(() => {});
        } catch (e) {}
      }
    })
    
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
    utils.writeLog('MCR_ValidationCheck', `Checked Validation for ${results.length} items for userId: ${userId}`, 'date').catch(() => {});
  } catch (e) {} finally {
    listedIdsArr = null;
  }
}

exports.runDepopItemsValidation = async (listedIdsArr, userId) => {
  // Depop
  try {
    const sql = 'SELECT dpUserId, country FROM depop_accounts WHERE userId=? AND isExpired=0'
    const [dpAccounts] = await promisePool.query(sql, [userId]);
    
    const results = await Bluebird.map(listedIdsArr, async ({ listedId, area }) => {
      const dpAccount = dpAccounts.find(dA => dA.country === area);
      const dpUserId = dpAccount?.dpUserId;
      if (!dpUserId) return;
      await utils.waitInMilliSec(500);
      return depopAPIs.isInvalidListingId(dpUserId, listedId);
    }, { concurrency: 1 });
    const queryArr = [];
    const queryParams = [];
    results.forEach(result => {
      if (result) {
        const { isInvalid, listedId, status } = result;
        if (isInvalid) {
          queryArr.push(`UPDATE depop_inventory SET existing=0 WHERE listedId=?`)
          queryParams.push([listedId]);
          // Log invalid item
          try {
            utils.writeLog('__DP_InvalidItems', JSON.stringify({ userId, listingId, status: status || 'Invalid' }), 'date').catch(() => {});
          } catch (e) {}
        }
      }
    })
    
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
    utils.writeLog('DP_ValidationCheck', `Checked Validation for ${results.length} items for userId: ${userId}`, 'date').catch(() => {});
  } catch (e) {} finally {
    listedIdsArr = null;
  }
}

exports.runEbayItemsValidation = async (listedIdsArr, userId) => {
  // eBay
  try {
    const sql = 'SELECT ebayUserId, ebayUsername, expireAt, accessToken, siteId FROM ebay_accounts WHERE userId=?'
    const [ebayAccs] = await promisePool.query(sql, [userId]);
    const promises = ebayAccs.map(acc => new Promise(async (res) => {
      let { ebayUserId, expireAt, accessToken, siteId } = acc;
      if (expireAt * 1000 <= Date.now()) {
        try {
          accessToken = await ebayAPIs.generateEbayAccessToken(ebayUserId);
        } catch (e) {
          accessToken = null;
        }
      }
      res({ accessToken, siteId });
    }))
    const tokens = await Promise.all(promises);
    const results = await Bluebird.map(listedIdsArr, ({ listedId, area, inventoryId }) => {
      let siteId = 0;
      if (area === 'ca' || area === 'CA') {
        siteId = 2;
      } else if (area === 'gb' || area === 'GB' || area === 'uk' || area === 'UK') {
        siteId = 3;
      }
      const accessToken = tokens.find(t => t.siteId === siteId)?.accessToken;
      if (!accessToken) return;
      return ebayAPIs.isInvalidListingId(accessToken, listedId, siteId, inventoryId, area, userId);
    }, { concurrency: 20 });
    const queryArr = [];
    const queryParams = [];
    results.forEach((result, i) => {
      const res = result || {};
      const { isInvalid, itemId, status } = res;
      if (isInvalid) {
        queryArr.push(`UPDATE ebay_inventory SET existing=0 WHERE listedId=?`)
        queryParams.push([itemId]);
        try {
          utils.writeLog('__EB_InvalidItems', JSON.stringify({ userId, listingId: itemId, status: status || 'Invalid' }), 'date').catch(() => {});
        } catch (e) {}
      }
    });
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
    utils.writeLog('EB_ValidationCheck', `Checked Validation for ${results.length} items for userId: ${userId}`, 'date').catch(() => {});
  } catch (e) {} finally {
    listedIdsArr = null;
  }
}

exports.runKidizenItemsValidation = async (listedIdsArr) => {
  // Kidizen
  // try {
  //   const results = await Bluebird.map(listedIdsArr, ({ listedId, area }) => {
  //     return kidizenAPIs.isInvalidListingId(listedId, area);
  //   }, { concurrency: 20 });
  //   const queryArr = [];
  //   const queryParams = [];
  //   results.forEach(result => {
  //     const { isInvalid, itemId } = result;
  //     if (isInvalid) {
  //       queryArr.push('UPDATE kidizen_inventory SET existing=0 WHERE listedId=?')
  //       queryParams.push([itemId]);
  //     }
  //   })
    
  //   if (queryArr.length > 0) {
  //     await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
  //   }
  // } catch (e) {} finally {
  //   listedIdsArr = null;
  // }
}

exports.runGrailedItemsValidation = async (listedIdsArr, userId) => {
  // Grailed
  try {
    const results = await Bluebird.map(listedIdsArr, ({ listedId, area }) => {
      return grailedAPIs.isInvalidListingId(listedId, area);
    }, { concurrency: 20 });
    const queryArr = [];
    const queryParams = [];
    results.forEach(result => {
      const { isInvalid, itemId, status } = result;
      if (isInvalid) {
        queryArr.push('UPDATE grailed_inventory SET existing=0 WHERE listedId=?')
        queryParams.push([itemId]);
        // Log invalid item
        try {
          utils.writeLog('__GD_InvalidItems', JSON.stringify({ userId, listingId: itemId, status: status || 'Invalid' }), 'date').catch(() => {});
        } catch (e) {}
      }
    })
    
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
    utils.writeLog('GD_ValidationCheck', `Checked Validation for ${results.length} items for userId: ${userId}`, 'date').catch(() => {});
  } catch (e) {} finally {
    listedIdsArr = null;
  }
}

exports.runVintedItemsValidation = async (listedIdsArr) => {
  // Vinted
  try {
    const results = await Bluebird.map(listedIdsArr, ({ listedId, area }) => {
      if (area === 'ca') {
        return;
      }
      return vintedAPIs.isInvalidListingId(listedId, area);
    }, { concurrency: 20 });
    const queryArr = [];
    const queryParams = [];
    results.forEach(result => {
      if (result) {
        const { isInvalid, itemId } = result;
        if (isInvalid) {
          queryArr.push('UPDATE vinted_inventory SET existing=0 WHERE listedId=?')
          queryParams.push([itemId]);
        }
      }
    })
    
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
  } catch (e) {} finally {
    listedIdsArr = null;
  }
}

exports.runEtsyItemsValidation = async (listedIdsArr, userId) => {
  // Etsy
  try {
    const results = await Bluebird.map(listedIdsArr, ({ listedId, area }) => {
      return etsyAPIs.isInvalidListingId(listedId, area);
    }, { concurrency: 10 });
    const queryArr = [];
    const queryParams = [];
    results.forEach(result => {
      const { isInvalid, itemId, status } = result;
      if (isInvalid) {
        queryArr.push('UPDATE etsy_inventory SET existing=0 WHERE listedId=?')
        queryParams.push([itemId]);
        // Log invalid item
        try {
          utils.writeLog('__ET_InvalidItems', JSON.stringify({ userId, listingId: itemId, status: status || 'Invalid' }), 'date').catch(() => {});
        } catch (e) {}
      }
    })
    
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
    utils.writeLog('ET_ValidationCheck', `Checked Validation for ${results.length} items for userId: ${userId}`, 'date').catch(() => {});
  } catch (e) {} finally {
    listedIdsArr = null;
  }
}

exports.runShopifyItemsValidation = async (listedIdsArr, userId) => {
  // Shopify
  try {
    const sql = 'SELECT shDomain, country FROM shopify_accounts WHERE userId=? AND isExpired=0'
    const [shAccounts] = await promisePool.query(sql, [userId]);
    const results = await Bluebird.map(listedIdsArr, ({ shopifySlug, area }) => {
      const shDomain = shAccounts.find(sA => sA.country?.toLowerCase() === area?.toLowerCase())?.shDomain;
      if (!shDomain) return;
      return shopifyAPIs.isInvalidListingId(shDomain.toLowerCase(), shopifySlug, area);
    }, { concurrency: 10 });
    const queryArr = [];
    const queryParams = [];
    results.forEach(result => {
      if (result) {
        const { isInvalid, shopifySlug } = result;
        if (isInvalid) {
          queryArr.push(`UPDATE shopify_inventory SET existing=0 WHERE shopifySlug=?`)
          queryParams.push([shopifySlug]);
        }
      }
    })
    
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
  } catch (e) {} finally {
    listedIdsArr = null;
  } 
}

exports.runWhatnotItemsValidation = async (listedIdsArr, userId) => {
  try {
    const sql = 'SELECT wnUserId, country FROM whatnot_accounts WHERE userId=? AND isExpired=0';
    const [wnAccounts] = await promisePool.query(sql, [userId]);
    const results = await Bluebird.map(listedIdsArr, ({ listedId, area }) => {
      const wnAccount = wnAccounts.find(wA => wA.country === area);
      const wnUserId = wnAccount?.wnUserId;
      if (!wnUserId) return;
      return whatnotAPIs.isInvalidListingId(wnUserId, listedId);
    }, { concurrency: 10 });
    const queryArr = [];
    const queryParams = [];
    results.forEach(result => {
      const { isInvalid, listedId, status } = result;
      if (isInvalid) {
        queryArr.push('UPDATE whatnot_inventory SET existing=0 WHERE listedId=?')
        queryParams.push([listedId]);
        // Log invalid item
        try {
          utils.writeLog('__WN_InvalidItems', JSON.stringify({ userId, listingId, status: status || 'Invalid' }), 'date').catch(() => {});
        } catch (e) {}
      }
    })
    
    if (queryArr.length > 0) {
      await promisePool.query(_.join(queryArr, '; '), _.flatten(queryParams))
    }
    utils.writeLog('WN_ValidationCheck', `Checked Validation for ${results.length} items for userId: ${userId}`, 'date').catch(() => {});
  } catch (e) {} finally {
    listedIdsArr = null;
  }
}

exports.runRelists = () => {
  this.scheduleMercariRelists();
  this.scheduleDepopRelists();
  this.scheduleEbayRelists();
  this.scheduleGrailedRelists();
  // this.scheduleKidizenRelists();
  this.scheduleEtsyRelists();
  this.scheduleWhatnotRelists();
}

exports.scheduleMercariRelists = async () => {
  while(true) {
    let sql = 'SELECT rs.userId, rs.maxAge, rs.relistedCount, rs.relistStartHour, rs.duration, rs.dailyLimit, rs.skipItemsWithLikes, ma.mcrUserId, ma.name AS mcrUsername, ma.deviceInfo, ma.cookie, ma.accessToken, ma.csrfToken, u.relistingCount, ' + 
              'u.email, u.relistingTrialEnded, u.isTester FROM relisting_settings rs LEFT JOIN mercari_accounts ma ON (rs.userId=ma.userId) LEFT JOIN users u ON ' + 
              '(rs.userId=u.id) WHERE rs.market=? AND rs.enabled=1 AND rs.relistedCount<10 AND rs.relistedCount<u.relistingCount AND ma.isExpired=0';
    const [results] = await promisePool.query(sql, [MARKETS.mercari]);
    if (results.length === 0) break;
    const uniqResults = _.shuffle(_.uniqBy(results, 'userId'));
    let index = 0;
    while(index < uniqResults.length) {
      let { userId, maxAge, relistedCount, mcrUserId, mcrUsername, relistingCount, relistingTrialEnded, isTester, relistStartHour, duration, dailyLimit, skipItemsWithLikes } = uniqResults[index];
      relistingCount = 10;
      if (dailyLimit) {
        relistingCount = Math.min(relistingCount, dailyLimit);
      }
      if ((relistedCount >= relistingCount) || !mcrUserId) {
        index ++;
        continue;
      };

      const ableToRelist = await utils.isSubscribedAnyPlan(userId, [...RELISTING_ALLOWED_PLANS, SUBSCRIBE_TYPES.automation])
      if (!ableToRelist && relistingTrialEnded && !isTester) {
        index ++;
        continue;
      };
     
      if (relistStartHour && duration) {
        // skip user relist based on relistStartHour and duration
        const currentTime = parseInt(moment().tz('America/New_York').format('H'));
        const startRelistTime = parseInt(relistStartHour);
        const endReslistTime = startRelistTime + parseInt(duration); //default duration 3 hours

        // skip relist if outside of relist window (${relistStartHour}:00 - ${endRelistTime}:00)
        if (currentTime < startRelistTime || currentTime >= endReslistTime){
          index ++;
          continue;
        }
      }

      const { success, message, data: relistData } = await mercariAPIs.runMercariRelist(userId, mcrUserId, mcrUsername, maxAge, skipItemsWithLikes);
      if (success) {
        if (relistData) {
          // update mercari relisting info
          const { oldItemId, newItemId, title, picture } = relistData;
          utils.writeLog('MR_' + mcrUsername, 'Relist success - ' + JSON.stringify({ oldItemId, newItemId, title }));
          sql = 'INSERT INTO relisting_logs (userId, market, oldItemId, itemId, title, picture) VALUES (?, ?, ?, ?, ?, ?); ' + 
                'UPDATE relisting_settings SET lastRelistAt=NOW(), relistedCount=relistedCount+1 WHERE userId=? AND market=?; ' +
                'UPDATE mercari_inventory SET listedId=?, existing=1, updatedAt=NOW(), updatedBy="relist" WHERE listedId=?'
          await promisePool.query(sql, [userId, MARKETS.mercari, oldItemId, newItemId, title, picture, userId, MARKETS.mercari, newItemId, oldItemId]);

          // update relists in mercari_daily_stats
          const todayDate = moment().tz('America/New_York').format('YYYY-MM-DD');
          const todayStats = await utils.getMercariDailyStats(mcrUserId, todayDate);
          if (todayStats == null) {
            sql = `INSERT INTO mercari_daily_stats (userId, mcrUserId, relists) VALUES (${userId}, ${mcrUserId}, 1)`;
          } else {
            sql = `UPDATE mercari_daily_stats SET relists=relists+1 WHERE mcrUserId=${mcrUserId} AND DATE(CONVERT_TZ(createdAt, 'UTC', 'America/New_York'))="${todayDate}"`;
          }
          await promisePool.query(sql);
        }
      } else {
        const oldItem = relistData;
        if (message === 'User information not found') {
          const title = Strings.mcrRelinkAccountRequired;
          const body = "Your Mercari account " + mcrUsername + " is expired in Sidekick Tools. Please re-link your Mercari account.";
          utils.sendFCM(userId, title, body, 'mercari_expired', true);
          sql = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE userId=?'
          await promisePool.query(sql, [message, userId]);
        }
        if (oldItem?.id) {
          const blockedFile = utils.getMercariBlockedFile(mcrUserId);
          let blockedData = await utils.readJsonFromFile(blockedFile, 'MR_' + mcrUsername, 'scheduleMercariRelists');
          if (!blockedData) {
            blockedData = { items: [], updatedAt: new Date() };
          }
          blockedData.items.push(oldItem.id);
          await utils.writeJsonToFile(blockedFile, blockedData, 'MR_' + mcrUsername, 'scheduleMercariRelists');
          if (message !== 'This item is not for sale.' &&
              message !== 'unexpected end of file' &&
              message !== 'Parse Error: Invalid character in chunk size' &&
              !_.startsWith(message, 'Request failed with status code') && 
              !_.endsWith(message, ':8800') &&
              !_.startsWith(message, 'socket hang up') &&
              !_.startsWith(message, 'maxContentLength size of')) {
            sql = 'INSERT INTO relisting_logs (userId, market, oldItemId, title, picture, error) VALUES (?, ?, ?, ?, ?, ?)'
            await promisePool.query(sql, [userId, MARKETS.mercari, oldItem.id, oldItem.title, oldItem.picture, message]);
          }
        }
      }
      await utils.waitInMilliSec(1000);
      index ++;
    }
    await utils.waitInMilliSec(10000);
  }
}

exports.scheduleDepopRelists = async () => {
  while(true) {
    try {
      let sql = 'SELECT rs.userId, rs.maxAge, rs.relistedCount, rs.relistStartHour, rs.duration, rs.dailyLimit, rs.skipItemsWithLikes, dp.dpUserId, dp.username AS dpUsername, dp.country, ' + 
                'u.email, u.relistingCount, u.relistingTrialEnded, u.isTester FROM relisting_settings rs LEFT JOIN depop_accounts dp ' + 
                'ON (rs.userId=dp.userId AND rs.country=dp.country) LEFT JOIN users u ON (rs.userId=u.id) WHERE rs.market=? AND ' + 
                'rs.enabled=1 AND rs.relistedCount<u.relistingCount AND dp.isExpired=0';
      const [results] = await promisePool.query(sql, [MARKETS.depop]);
      if (results.length === 0) break;
      const uniqResults = _.shuffle(_.uniqBy(results, 'dpUserId'));
      let index = 0;
      while (index < uniqResults.length) {
        let { 
          userId, 
          maxAge, 
          relistedCount, 
          dpUserId, 
          dpUsername, 
          country, 
          email, 
          relistingCount, 
          relistingTrialEnded, 
          isTester,
          relistStartHour,
          duration,
          dailyLimit,
          skipItemsWithLikes
        } = uniqResults[index];
        if (dailyLimit) {
          relistingCount = Math.min(relistingCount, dailyLimit);
        }
        if ((relistedCount >= relistingCount) || !dpUserId) {
          index ++;
          continue;
        }
        const ableToRelist = await utils.isSubscribedAnyPlan(userId, RELISTING_ALLOWED_PLANS);
        if (!ableToRelist && relistingTrialEnded && !isTester) {
          index ++;
          continue;
        }

        if (relistStartHour && duration) {
          //skip user relist based on relistStartHour and duration
          const currentTime = parseInt(moment().tz('America/New_York').format('H'));
          const startRelistTime = parseInt(relistStartHour);
          const endReslistTime = startRelistTime + parseInt(duration); //default duration 3 hours
        
          //skip relist if outside of relist window (${relistStartHour}:00 - ${endRelistTime}:00)
          if (currentTime < startRelistTime || currentTime >= endReslistTime){
            index ++;
            continue;
          }
        }
    
        const { success, message, data: relistData } = await depopAPIs.runDepopRelist(dpUserId, dpUsername, maxAge, skipItemsWithLikes);
        if (success) {
          if (relistData) {
            const { oldItemId, newItemId, oldItemSlug, newItemSlug, title, picture, dateCreated } = relistData;
            utils.writeLog('DP_' + dpUsername, 'Relist success - ' + JSON.stringify({ oldItemId, newItemId, oldItemSlug, newItemSlug, title, dateCreated: new Date(dateCreated) }));
            const userLocalDate = await utils.getUserLocalDate(userId);
            sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, itemId, slug, title, picture) VALUES (?, ?, ?, ?, ?, ?, ?, ?); ' +
                  'UPDATE relisting_settings SET lastRelistAt=NOW(), relistedCount=relistedCount+1 WHERE userId=? AND market=? AND country=?; ' +
                  'UPDATE depop_inventory SET listedId=?, depopSlug=?, existing=1, updatedAt=NOW(), updatedBy="relist" WHERE listedId=?; ' +
                  'INSERT INTO depop_daily_stats (userId, dpUserId, relists, userLocalDate) VALUES (?, ?, 1, ?) ON DUPLICATE KEY UPDATE relists=relists+1'
            await promisePool.query(sql, [userId, MARKETS.depop, country.toLowerCase(), `${oldItemId}`, `${newItemId}`, newItemSlug, title, picture, userId, 
                                          MARKETS.depop, country.toLowerCase(), `${newItemId}`, newItemSlug, `${oldItemId}`, userId, dpUserId, userLocalDate]);
          }
        } else {
          const oldItem = relistData;
          if (message === Strings.dpAccountExpired) {
            const title = Strings.dpRelinkAccountRequired;
            const body = Strings.dpAccountExpired;
            utils.sendFCM(userId, title, body, 'depop_expired', true);
            sql = 'UPDATE depop_accounts SET expiredAt=?, isExpired=?, expiredReason=? WHERE dpUserId=?'
            await promisePool.query(sql, [Math.floor(Date.now() / 1000), 1, message, dpUserId]);
          }
          if (oldItem?.id) {
            const blockedFile = utils.getDepopBlockedFile(dpUserId);
            let blockedData = await utils.readJsonFromFile(blockedFile, 'DP_' + dpUsername, 'scheduleDepopRelists');
            if (!blockedData) {
              blockedData = { items: [], updatedAt: new Date() };
            }
            blockedData.items.push(oldItem.id);
            await utils.writeJsonToFile(blockedFile, blockedData, 'DP_' + dpUsername, 'scheduleDepopRelists');
            if (!_.startsWith(message, 'Request failed with status code') && 
                !_.endsWith(message, ':8800') && 
                !_.startsWith(message, 'maxContentLength size of') &&
                !_.startsWith(message, "Failed to retrieve item's ID") &&
                !_.startsWith(message, '<!doctype html>')) {
              sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, slug, title, picture, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
              await promisePool.query(sql, [userId, MARKETS.depop, country.toLowerCase(), oldItem.id, oldItem.slug, oldItem.title, oldItem.picture, message]);
            }
          }
        }
        index ++;
        await utils.waitInMilliSec(1000);
      }
      await utils.waitInMilliSec(10000);
    } catch (e) {
      console.log("Depop relisting excpetion: ", e);
    }
  }
}

exports.scheduleEbayRelists = async () => {
  while(true) {
    try {
      let sql = 'SELECT rs.userId, rs.maxAge, rs.relistedCount, rs.relistStartHour, rs.duration, rs.country, rs.relistType, rs.dailyLimit, rs.skipItemsWithLikes, eb.ebayUserId, eb.ebayUsername, u.relistingCount, u.email, u.relistingTrialEnded, u.isTester ' + 
                'FROM relisting_settings rs LEFT JOIN ebay_accounts eb ON (rs.userId=eb.userId AND rs.country=eb.country) LEFT JOIN users u ON (rs.userId=u.id) WHERE rs.market=? AND rs.relistedCount<u.relistingCount AND rs.enabled=1 AND eb.isExpired=0';
      const [results] = await promisePool.query(sql, [MARKETS.ebay]);
      if (results.length === 0) break;
      const uniqResults = _.shuffle(_.uniqBy(results, 'ebayUserId'));
      let index = 0;
      while(index < uniqResults.length) {
        let { 
          userId, 
          maxAge, 
          relistedCount, 
          country, 
          ebayUserId, 
          relistType, 
          ebayUsername, 
          relistingCount, 
          email, 
          relistingTrialEnded, 
          isTester,
          relistStartHour,
          duration,
          dailyLimit,
          skipItemsWithLikes
        } = uniqResults[index];
        try {
          if (email === 'mashdris@yahoo.com') { // limit relisting count to 5 as per the user's request
            relistingCount = 5;
          }
          if (dailyLimit) {
            relistingCount = Math.min(relistingCount, dailyLimit);
          }
          if (email === 'mhughes@shiparock.com') { // Sidekick Gold subscriber wants relisting up to 20 items
            sql = 'UPDATE users SET relistingCount=? WHERE email=?'
            pool.query(sql, [20, "mhughes@shiparock.com"], (err) => {if (err) throw err;});
            relistingCount = 20;
          }
          if ((relistedCount >= relistingCount) || !ebayUserId) { index ++; continue; }

          const ableToRelist = await utils.isSubscribedAnyPlan(userId, RELISTING_ALLOWED_PLANS);
          if (!ableToRelist && relistingTrialEnded && !isTester) {
            index ++;
            continue;
          }

          if (relistStartHour && duration) {
            //skip user relist based on relistStartHour and duration
            const currentTime = parseInt(moment().tz('America/New_York').format('H'));
            const startRelistTime = parseInt(relistStartHour);
            const endReslistTime = startRelistTime + parseInt(duration); //default duration 3 hours
            //skip relist if outside of relist window (${relistStartHour}:00 - ${endRelistTime}:00)
            if (currentTime < startRelistTime || currentTime >= endReslistTime){
              index ++;
              continue;
            }
          }
         
          const { success, message, data: relistData } = await ebayAPIs.runEbayRelist(ebayUserId, maxAge, relistType, skipItemsWithLikes);
          if (success) {
            if (relistData) {
              const { oldItemId, newItemId, title, picture } = relistData;
              utils.writeLog('EB_' + ebayUsername, 'Relist success - ' + JSON.stringify({ oldItemId, newItemId, title, relistingCount, relistedCount }));
              const userLocalDate = await utils.getUserLocalDate(userId);
              sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, itemId, title, picture) VALUES (?, ?, ?, ?, ?, ?, ?); ' + 
                    'UPDATE relisting_settings SET lastRelistAt=NOW(), relistedCount=relistedCount+1 WHERE userId=? AND market=? AND country=?; ' + 
                    'UPDATE ebay_inventory SET listedId=?, existing=1, updatedAt=NOW(), updatedBy="relist" WHERE listedId=?; ' +
                    'INSERT INTO ebay_daily_stats (userId, ebayUserId, relists, userLocalDate) VALUES (?, ?, 1, ?) ON DUPLICATE KEY UPDATE relists=relists+1'
              await promisePool.query(sql, [userId, MARKETS.ebay, country.toLowerCase(), oldItemId, newItemId, title, picture, 
                                            userId, MARKETS.ebay, country.toLowerCase(), newItemId, oldItemId, userId, ebayUserId, userLocalDate]);
            }
          } else {
            const oldItem = relistData;
            if (message === 'invalid_grant' || message === Strings.ebAccountExpired) {
              sql = 'UPDATE ebay_accounts SET isExpired=1, expiredReason=? WHERE ebayUserId=?'
              pool.query(sql, [message, ebayUserId], (err) => {
                if (err) throw err;
              });
            }
            if (oldItem?.id) {
              const blockedFile = utils.getEbayBlockedFile(ebayUserId);
              let blockedData = await utils.readJsonFromFile(blockedFile, 'EB_' + ebayUsername, 'scheduleEbayRelists');
              if (!blockedData) {
                blockedData = { items: [], updatedAt: new Date() };
              }
              blockedData.items.push(oldItem.id);
              await utils.writeJsonToFile(blockedFile, blockedData, 'EB_' + ebayUsername, 'scheduleEbayRelists');
              if (!_.startsWith(message, 'Request failed with status code') && 
                  !_.endsWith(message, ':8800') && 
                  !_.startsWith(message, 'maxContentLength size of')) {
                sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, title, picture, error) VALUES (?, ?, ?, ?, ?, ?, ?)'
                pool.query(sql, [userId, MARKETS.ebay, country.toLowerCase(), oldItem.id, oldItem.title, oldItem.picture, message], (err) => {
                  if (err) throw err;
                });
              }
            }
          }
        } catch (e) {
          if (e.response?.data?.message === 'invalid_grant') {
            sql = 'UPDATE ebay_accounts SET isExpired=1, expiredReason=? WHERE ebayUserId=?'
            pool.query(sql, ["invalid_grant", ebayUserId], (err) => {
              if (err) throw err;
            });
          }
          console.log("eBay relist exception: ", e.response?.data?.message ?? e, { ebayUsername, userId, maxAge });
        }
        index ++;
        await utils.waitInMilliSec(1000);
      }
      await utils.waitInMilliSec(10000);
    } catch (e) {
      console.log("eBay relisting excpetion: ", e);
    }
  }
}

exports.scheduleGrailedRelists = async () => {
  while(true) {
    try {
      let sql = 'SELECT rs.userId, rs.country, rs.maxAge, rs.relistedCount, rs.relistStartHour, rs.duration, rs.dailyLimit, rs.skipItemsWithLikes, gd.gdUserId, gd.gdUsername, gd.country, u.email, u.relistingCount, u.relistingTrialEnded, u.isTester ' + 
                'FROM relisting_settings rs LEFT JOIN grailed_accounts gd ON (rs.userId=gd.userId AND rs.country=gd.country) LEFT JOIN users u ON (rs.userId=u.id) WHERE rs.market=? AND rs.enabled=1 AND ' + 
                'rs.relistedCount<u.relistingCount AND gd.isExpired=0';
      const [results] = await promisePool.query(sql, [MARKETS.grailed]);
      if (results.length === 0) break;
      const uniqResults = _.shuffle(_.uniqBy(results, 'gdUserId'));
      let index = 0;
      while(index < uniqResults.length) {
        let { userId, country, maxAge, relistedCount, gdUserId, gdUsername, email, relistingCount, relistingTrialEnded, isTester, relistStartHour, duration, dailyLimit, skipItemsWithLikes } = uniqResults[index];
        if (dailyLimit) {
          relistingCount = Math.min(relistingCount, dailyLimit);
        }
        if ((relistedCount >= relistingCount) || !gdUserId) { index ++; continue; }

        const ableToRelist = await utils.isSubscribedAnyPlan(userId, RELISTING_ALLOWED_PLANS);
        if (!ableToRelist && relistingTrialEnded && !isTester) {
          index ++;
          continue;
        }

        if (relistStartHour && duration) {
          //skip user relist based on relistStartHour and duration
          const currentTime = parseInt(moment().tz('America/New_York').format('H'));
          const startRelistTime = parseInt(relistStartHour);
          const endReslistTime = startRelistTime + parseInt(duration); //default duration 3 hours
          //skip relist if outside of relist window (${relistStartHour}:00 - ${endRelistTime}:00)
          if (currentTime < startRelistTime || currentTime >= endReslistTime){
            index ++;
            continue;
          }
        }

        const { success, message, data: relistData } = await grailedAPIs.runGrailedRelist(userId, gdUserId, gdUsername, maxAge, skipItemsWithLikes);
        if (success) {
          if (relistData) {
            const { oldItemId, newItemId, title, picture, imageUrl } = relistData;
            sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, itemId, title, picture) VALUES (?, ?, ?, ?, ?, ?, ?); ' + 
                  'UPDATE relisting_settings SET lastRelistAt=NOW(), relistedCount=relistedCount+1 WHERE userId=? AND market=? AND country=?; ' + 
                  'UPDATE grailed_inventory SET listedId=?, existing=1, updatedAt=NOW(), updatedBy="relist" WHERE listedId=?'
            await promisePool.query(sql, [userId, MARKETS.grailed, country.toLowerCase(), oldItemId, newItemId, title, picture ?? imageUrl, 
                                          userId, MARKETS.grailed, country.toLowerCase(), newItemId, oldItemId]);
          }
        } else {
          const oldItem = relistData;
          if (message === Strings.gdAccountExpired) {
            const title = Strings.gdRelinkAccountRequired;
            const body = "Your Grailed account " + gdUsername + " is expired in Sidekick Tools. Please re-link your Grailed account.";
            utils.sendFCM(userId, title, body, 'grailed_expired', true);
            sql = 'UPDATE grailed_accounts SET isExpired=1 WHERE gdUserId=?'
            pool.query(sql, [gdUserId], (err) => {
              if (err) throw err;
            });
          }
          if (oldItem?.id) {
            const blockedFile = utils.getGrailedBlockedFile(gdUserId);
            let blockedData = await utils.readJsonFromFile(blockedFile, 'GD_' + gdUsername, 'scheduleGrailedRelists');
            if (!blockedData) {
              blockedData = { items: [], updatedAt: new Date() };
            }
            blockedData.items.push(oldItem.id);
            await utils.writeJsonToFile(blockedFile, blockedData, 'GD_' + gdUsername, 'scheduleGrailedRelists');
            if (!_.startsWith(message, 'Request failed with status code') && 
                !_.endsWith(message, ':8800') && 
                !_.startsWith(message, 'maxContentLength size of')) {
              sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, title, picture, error) VALUES (?, ?, ?, ?, ?, ?, ?)'
              pool.query(sql, [userId, MARKETS.grailed, country, oldItem.id, oldItem.title, oldItem.picture ?? oldItem.imageUrl, message], (err) => {
                if (err) throw err;
              });
            }
          }
        }
        index ++;
        await utils.waitInMilliSec(1000);
      }
      await utils.waitInMilliSec(10000);
    } catch (e) {
      console.log("Grailed relisting excpetion: ", e);
    }
  }
}

// exports.scheduleKidizenRelists = async () => {
//   while(true) {
//     try {
//       let sql = 'SELECT rs.userId, rs.maxAge, rs.relistedCount, kz.kzUserId, kz.username AS kzUsername, u.email, ' + 
//                   'u.relistingCount, u.relistingTrialEnded, u.isTester FROM relisting_settings rs LEFT JOIN kidizen_accounts kz ON ' + 
//                   '(rs.userId=kz.userId) LEFT JOIN users u ON (rs.userId=u.id) WHERE rs.market=? AND rs.relistedCount<u.relistingCount AND rs.enabled=1 AND kz.isExpired=0';
//       const [results] = await promisePool.query(sql, [MARKETS_NOT_SUPPORT.kidizen]);
//       if (results.length === 0) break;
//       const uniqResults = _.shuffle(_.uniqBy(results, 'userId'));
//       let index = 0;
//       while(index < uniqResults.length) {
//         let { userId, maxAge, relistedCount, kzUserId, kzUsername, relistingCount, relistingTrialEnded, isTester } = uniqResults[index];
//         if ((relistedCount >= relistingCount) || !kzUserId) {
//           index ++;
//           continue;
//         };

//         const ableToRelist = await utils.isSubscribedAnyPlan(userId, RELISTING_ALLOWED_PLANS);
//         if (!ableToRelist && relistingTrialEnded && !isTester) {
//           index ++;
//           continue;
//         };
        
//         const { success, message, data: relistData } = await kidizenAPIs.runKidizenRelist(kzUserId, kzUsername, maxAge);
//         if (success) {
//           if (relistData) {
//             const { oldItemId, newItemId, title, picture, imageUrl } = relistData;
//             sql = 'INSERT INTO relisting_logs (userId, market, oldItemId, itemId, title, picture) VALUES (?, ?, ?, ?, ?, ?); ' +
//                   'UPDATE relisting_settings SET lastRelistAt=NOW(), relistedCount=relistedCount+1 WHERE userId=? AND market=?; ' +
//                   'UPDATE kidizen_inventory SET listedId=?, existing=1 WHERE listedId=?'
//             await promisePool.query(sql, [userId, MARKETS_NOT_SUPPORT.kidizen, oldItemId, newItemId, title, picture ?? imageUrl, 
//                                           userId, MARKETS_NOT_SUPPORT.kidizen, `${newItemId}`, `${oldItemId}`]);
//           }
//         } else {
//           const oldItem = relistData;            
//           if (message === Strings.kdAccountExpired) {
//             const title = Strings.kdRelinkAccountRequired;
//             const body = "Your Kidizen account is expired in Sidekick Tools. Please re-link your Kidizen account.";
//             utils.sendFCM(userId, title, body, 'kidizen_expired', true);
//             sql = 'UPDATE kidizen_accounts SET expiresAt=?, isExpired=?, expiredReason=? WHERE userId=?'
//             pool.query(sql, [Math.floor(Date.now() / 1000), 1, message, userId], (err) => {
//               if (err) throw err;
//             });
//           }
//           if (oldItem?.id && 
//               !_.startsWith(message, 'Request failed with status code') && 
//               !_.endsWith(message, ':8800') && 
//               !_.startsWith(message, 'maxContentLength size of')) {
//             const blockedFile = utils.getKidizenBlockedFile(kzUserId);
//             let blockedData = await utils.readJsonFromFile(blockedFile, 'KD_' + kzUsername, 'scheduleKidizenRelists');
//             if (!blockedData) {
//               blockedData = { items: [], updatedAt: new Date() };
//             }
//             blockedData.items.push(oldItem.id);
//             utils.writeJsonToFile(blockedFile, blockedData, 'KD_' + kzUsername, 'scheduleKidizenRelists');

//             sql = 'INSERT INTO relisting_logs (userId, market, oldItemId, title, picture, error) VALUES (?, ?, ?, ?, ?, ?)'
//             pool.query(sql, [userId, MARKETS_NOT_SUPPORT.kidizen, oldItem.id, oldItem.title, oldItem.picture ?? oldItem.imageUrl, message], (err) => {
//               if (err) throw err;
//             });
//           }
//         }
//         index ++;
//         await utils.waitInMilliSec(1000);
//       }
//       await utils.waitInMilliSec(10000);
//     } catch (e) {
//       console.log("Kidizen relisting excpetion: ", e);
//     }
//   }
// }

exports.scheduleEtsyRelists = async () => {
  while(true) {
    let sql = 'SELECT rs.userId, rs.maxAge, rs.relistedCount, rs.relistStartHour, rs.duration,  rs.dailyLimit, rs.skipItemsWithLikes, et.shopId, et.etUserId, et.etUsername, et.cookie, et.country, u.email, u.relistingCount, u.relistingTrialEnded, u.isTester FROM relisting_settings rs ' + 
              'LEFT JOIN etsy_accounts et ON (rs.userId=et.userId AND rs.country=et.country) LEFT JOIN users u ON (rs.userId=u.id) WHERE rs.market=? AND rs.enabled=1 AND rs.relistedCount<u.relistingCount AND et.isExpired=0';
    const [results] = await promisePool.query(sql, [MARKETS.etsy]);
    if (results.length === 0) break;
    const uniqResults = _.uniqBy(_.uniqBy(results, 'etUserId'));
    let index = 0;
    while(index < uniqResults.length) {
      let { userId, maxAge, relistedCount, etUserId, etUsername, country, cookie, relistingCount, relistingTrialEnded, isTester, relistStartHour, duration, dailyLimit, skipItemsWithLikes } = uniqResults[index];
      relistingCount = 10;
      if (dailyLimit) {
        relistingCount = Math.min(relistingCount, dailyLimit);
      }
      if ((relistedCount >= relistingCount) || !etUserId) { index ++; continue; }

      const ableToRelist = await utils.isSubscribedAnyPlan(userId, RELISTING_ALLOWED_PLANS);
      if (!ableToRelist && relistingTrialEnded && !isTester) {
        index ++;
        continue;
      }
      
      if (relistStartHour && duration) {
        //skip user relist based on relistStartHour and duration
        const currentTime = parseInt(moment().tz('America/New_York').format('H'));
        const startRelistTime = parseInt(relistStartHour);
        const endReslistTime = startRelistTime + parseInt(duration); //default duration 3 hours
        //skip relist if outside of relist window (${relistStartHour}:00 - ${endRelistTime}:00)
        if (currentTime < startRelistTime || currentTime >= endReslistTime){
          index ++;
          continue;
        }
      }

      const { success, message, data: relistData } = await etsyAPIs.runEtsyRelist(etUserId, etUsername, cookie, maxAge, userId, country, skipItemsWithLikes);
      if (success) {
        if (relistData) {
          const { oldItemId, newItemId, title, picture } = relistData;
          utils.writeLog('ET_' + etUsername, 'Relist success - ' + JSON.stringify({ oldItemId, newItemId, title }));
          sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, itemId, title, picture) VALUES (?, ?, ?, ?, ?, ?, ?); ' + 
                'UPDATE relisting_settings SET lastRelistAt=NOW(), relistedCount=relistedCount+1 WHERE userId=? AND market=? AND country=?; ' + 
                'UPDATE etsy_inventory SET listedId=?, existing=1, updatedAt=NOW(), updatedBy="relist" WHERE listedId=?'
          await promisePool.query(sql, [userId, MARKETS.etsy, country.toLowerCase(), oldItemId, newItemId, title, picture, 
                                        userId, MARKETS.etsy, country.toLowerCase(), newItemId, oldItemId]);
        }
      } else {
        const oldItem = relistData;
        if (message === Strings.etAccountExpired) {
          const title = Strings.etRelinkAccountRequired;
          const body = "Your Etsy account " + etUsername + " is expired in Sidekick Tools. Please re-link your Etsy account.";
          utils.sendFCM(userId, title, body, 'etsy_expired', true);
          sql = 'UPDATE etsy_accounts SET isExpired=1 WHERE etUserId=?'
          pool.query(sql, [etUserId], (err) => {
            if (err) throw err;
          });
        }
        if (oldItem?.id) {
          const blockedFile = utils.getEtsyBlockedFile(etUserId);
          let blockedData = await utils.readJsonFromFile(blockedFile, 'ET_' + etUsername, 'scheduleEtsyRelists');
          if (!blockedData) {
            blockedData = { items: [], updatedAt: new Date() };
          }
          blockedData.items.push(oldItem.id);
          await utils.writeJsonToFile(blockedFile, blockedData, 'ET_' + etUsername, 'scheduleEtsyRelists');
          if (!_.startsWith(message, 'Request failed with status code') && 
              !_.endsWith(message, ':8800') && 
              !_.startsWith(message, 'maxContentLength size of')) {
            sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, title, picture, error) VALUES (?, ?, ?, ?, ?, ?, ?)'
            pool.query(sql, [userId, MARKETS.etsy, country.toLowerCase(), oldItem.id, oldItem.title, oldItem.imageUrl, message], (err) => {
              if (err) throw err;
            });
          }
        }
      }
      index ++;
      await utils.waitInMilliSec(1000);
    }
    await utils.waitInMilliSec(10000);
  }
}

exports.scheduleWhatnotRelists = async () => {
  while(true) {
    try {
      let sql = 'SELECT rs.userId, rs.country, rs.maxAge, rs.relistedCount, rs.relistStartHour, rs.duration, rs.dailyLimit, rs.skipItemsWithLikes, wa.wnUserId, wa.wnUsername, wa.country, u.email, u.relistingCount, u.relistingTrialEnded, u.isTester ' + 
                'FROM relisting_settings rs LEFT JOIN whatnot_accounts wa ON (rs.userId=wa.userId AND rs.country=wa.country) LEFT JOIN users u ON (rs.userId=u.id) WHERE rs.market=? AND rs.enabled=1 AND ' + 
                'rs.relistedCount<u.relistingCount AND wa.isExpired=0';
      const [results] = await promisePool.query(sql, [MARKETS.whatnot]);
      if (results.length === 0) break;
      const uniqResults = _.shuffle(_.uniqBy(results, 'wnUserId'));
      let index = 0;
      while(index < uniqResults.length) {
        let { userId, country, maxAge, relistedCount, wnUserId, wnUsername, email, relistingCount, relistingTrialEnded, isTester, relistStartHour, duration, dailyLimit, skipItemsWithLikes } = uniqResults[index];
        if (dailyLimit) {
          relistingCount = Math.min(relistingCount, dailyLimit);
        }
        if ((relistedCount >= relistingCount) || !wnUserId) { index ++; continue; }
        const ableToRelist = await utils.isSubscribedAnyPlan(userId, RELISTING_ALLOWED_PLANS);
        if (!ableToRelist && relistingTrialEnded && !isTester) {
          index ++;
          continue;
        }

        if (relistStartHour && duration) {
          //skip user relist based on specified relistStartHour and duration
          const currentTime = parseInt(moment().tz('America/New_York').format('H'));
          const startRelistTime = parseInt(relistStartHour);
          const endReslistTime = startRelistTime + parseInt(duration); //default duration 3 hours
          //skip relist if outside of relist window (${relistStartHour}:00 - ${endRelistTime}:00)
          if (currentTime < startRelistTime || currentTime >= endReslistTime){
            index ++;
            continue;
          }
        }

        const { success, message, data: relistData } = await whatnotAPIs.runWhatnotRelist(wnUserId, wnUsername, maxAge, skipItemsWithLikes);
        if (success) {
          if (relistData) {
            const { oldItemId, newItemId, title, picture, imageUrl } = relistData;
            utils.writeLog('WN_' + wnUsername, 'Relist success - ' + JSON.stringify({ oldItemId, newItemId, title }));
            const userLocalDate = await utils.getUserLocalDate(userId);
            sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, itemId, title, picture) VALUES (?, ?, ?, ?, ?, ?, ?); ' + 
                  'UPDATE relisting_settings SET lastRelistAt=NOW(), relistedCount=relistedCount+1 WHERE userId=? AND market=? AND country=?; ' + 
                  'UPDATE whatnot_inventory SET listedId=?, existing=1, updatedAt=NOW(), updatedBy="relist" WHERE listedId=?; ' +
                  'INSERT INTO whatnot_daily_stats (userId, wnUserId, relists, userLocalDate) VALUES (?, ?, 1, ?) ON DUPLICATE KEY UPDATE relists=relists+1'
            await promisePool.query(sql, [userId, MARKETS.whatnot, country.toLowerCase(), oldItemId, newItemId, title, picture ?? imageUrl, 
                                          userId, MARKETS.whatnot, country.toLowerCase(), newItemId, oldItemId, userId, wnUserId, userLocalDate]);
          }
        } else {
          const oldItem = relistData;
          if (message === Strings.wnAccountExpired) {
            const title = Strings.wnRelinkAccountRequired;
            const body = "Your Whatnot account " + wnUsername + " is expired in Sidekick Tools. Please re-link your Whatnot account.";
            utils.sendFCM(userId, title, body, 'whatnot_expired', true);
            sql = 'UPDATE whatnot_accounts SET isExpired=1 WHERE wnUserId=?'
            pool.query(sql, [wnUserId], (err) => {
              if (err) throw err;
            });
          }
          if (oldItem?.id && oldItem.images?.[0]?.url) {
            const blockedFile = utils.getWhatnotBlockedFile(wnUserId);
            let blockedData = await utils.readJsonFromFile(blockedFile, 'WN_' + wnUsername, 'scheduleWhatnotRelists');
            if (!blockedData) {
              blockedData = { items: [], updatedAt: new Date() };
            }
            blockedData.items.push(oldItem.id);
            await utils.writeJsonToFile(blockedFile, blockedData, 'WN_' + wnUsername, 'scheduleWhatnotdRelists');
            if (!_.startsWith(message, 'Request failed with status code') && 
              !_.endsWith(message, ':8800') && 
              !_.startsWith(message, 'maxContentLength size of') &&
              !(message === Strings.wnItemNotFound)) {
              sql = 'INSERT INTO relisting_logs (userId, market, country, oldItemId, title, picture, error) VALUES (?, ?, ?, ?, ?, ?, ?)'
              pool.query(sql, [userId, MARKETS.whatnot, country, oldItem.id, oldItem.title, oldItem.images?.[0]?.url, message], (err) => {
                if (err) throw err;
              });
            }
          }
        }
        index ++;
        await utils.waitInMilliSec(1000);
      }
      await utils.waitInMilliSec(10000);
    } catch (e) {
      console.log("Whatnot relisting exception: ", e);
    }
  }
}

exports.scheduleDeleteDuplicatedIds = () => {
  schedule.scheduleJob("*/5 * * * *", () => {
    const mcrDuplicatedIdFile = utils.getMercariDuplicatedIdFile();
    const dpDuplicatedIdFile = utils.getDepopDuplicatedIdFile();
    const gdDuplicatedIdFile = utils.getGrailedDuplicatedIdFile();
    // const kdDuplicatedIdFile = utils.getKidizenDuplicatedIdFile();
    const etDuplicatedIdFile = utils.getEtsyDuplicatedIdFile();
    const wnDuplicatedIdFile = utils.getWhatnotDuplicatedIdFile();
    const files = [mcrDuplicatedIdFile, dpDuplicatedIdFile, gdDuplicatedIdFile, /*kdDuplicatedIdFile,*/ etDuplicatedIdFile, wnDuplicatedIdFile];
    files.forEach(async (duplicatedIdFile, index) => {
      const isExist = fs.existsSync(duplicatedIdFile);
      if (isExist) {
        const data = await utils.readJsonFromFile(duplicatedIdFile);
        if (data?.length > 0) {
          let market;
          if (index === 0) {
            market = MARKETS.mercari;
          } else if (index === 1) {
            market = MARKETS.depop;
          } else if (index === 2) {
            market = MARKETS.grailed;
          // } else if (index === 3) {
          //   market = MARKETS_NOT_SUPPORT.kidizen;
          } else if (index === 3) {
            market = MARKETS.etsy;
          }  else if (index === 4) {
            market = MARKETS.whatnot
          }
          console.log("Duplicated ids detected: ", { market, count: data.length });
          const removedOldIds = await this.delistOldMultiItems(data, market);
          console.log("Removed duplicated ids: ", { market, count: removedOldIds.length });
          if (removedOldIds.length > 0) {
            await utils.writeJsonToFile(files[index], data.filter(d => !removedOldIds.includes(d.oldId)));
          }
        }
      }
    })
  })
}

exports.delistOldMultiItems = async (oldItems, market) => {
  const promises = oldItems.map(async oldItem => new Promise(async (res, rej) => {
    if (market === MARKETS.mercari) {
      try {
        const { oldId, mcrUserId } = oldItem;
        await mercariAPIs.delistItemOnMercari(mcrUserId, oldId);
        res(oldId);
      } catch (e) {
        rej(e);
      }
    } else if (market === MARKETS.depop) {
      const { oldId, dpUserId } = oldItem;
      try {
        await depopAPIs.delistItemOnDepop(oldId, dpUserId)
        res(oldId)
      } catch (e) {
        rej(e);
      }
    } else if (market === MARKETS.grailed) {
      const { oldId, gdUserId } = oldItem;
      try {
        await grailedAPIs.delistItemOnGrailed(gdUserId, oldId);
        res(oldId);
      } catch (e) {
        rej(e);
      }
    // } else if (market === MARKETS_NOT_SUPPORT.kidizen) {
    //   const { oldId, kzUserId } = oldItem;
    //   try {
    //     await kidizenAPIs.delistItemOnKidizen(kzUserId, oldId);
    //     res(oldId);
    //   } catch (e) {
    //     rej(e);
    //   }
    } else if (market === MARKETS.etsy) {
      const { oldId, etUserId } = oldItem;
      try {
        await etsyAPIs.delistItemOnEtsy(etUserId, oldId);
        res(oldId);
      } catch (e) {
        rej(e);
      }
    } else if (market === MARKETS.whatnot) {
      const { oldId, wnUserId } = oldItem;
      try {
        const sessionId = uuidv4();
        const viewId = uuidv4();
        await whatnotAPIs.delistItemOnWhatnot(wnUserId, oldId, sessionId, viewId);
      } catch (e) {
        rej(e);
      }
    }
  }))
  const removedOldIds = [];
  const results = await Promise.allSettled(promises);
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      removedOldIds.push(result.value);
    } else if (result.status === 'rejected') {
      if (DELIST_NOT_REQUIRED.includes(result.reason) || DELIST_NOT_REQUIRED.includes(result.reason.message)) {
        removedOldIds.push(oldItems[index].oldId);
      }
    }
  })
  return removedOldIds;
}

exports.scheduleDelistFailedItems = () => {
  schedule.scheduleJob("30 */1 * * *", () => {
    const dpFailedFile = utils.getDepopDelistFailedFile();
    const pmFailedFile = utils.getPoshmarkDelistFailedFile();
    const mcrFailedFile = utils.getMercariDelistFailedFile();
    const ebFailedFile = utils.getEbayDelistFailedFile();
    const gdFailedFile = utils.getGrailedDelistFailedFile();
    const etFailedFile = utils.getEtsyDelistFailedFile();
    const wnFailedFile = utils.getWhatnotDelistFailedFile();
    const files = [dpFailedFile, pmFailedFile, mcrFailedFile, ebFailedFile, gdFailedFile, etFailedFile, wnFailedFile];
    files.forEach(async (delistedFailedFile, index) => {
      const isExist = fs.existsSync(delistedFailedFile);
      if (isExist) {
        const data = await utils.readJsonFromFile(delistedFailedFile);
        if (data?.length > 0) {
          let market;
          if (index === 0) {
            market = MARKETS.depop;
          } else if (index === 1) {
            market = MARKETS.poshmark;
          } else if (index === 2) {
            market = MARKETS.mercari;
          } else if (index === 3) {
            market = MARKETS.ebay;
          } else if (index === 4) {
            market = MARKETS.grailed;
          } else if (index === 5) {
            market = MARKETS.etsy;
          } else if (index === 6) {
            market = MARKETS.whatnot;
          }
          await this.delistFailedItems(data, market, delistedFailedFile);
        }
      }
    })
  })
}

exports.delistFailedItems = async (failedItems, market, delistedFailedFile) => {
  const newFailedItems = [];
  const delistedItemIds = [];
  const notRequiredItemIds = [];

  const results = await Bluebird.map(failedItems, async (failedItem) => {
    const { inventoryId, area, itemId, failedReason, date } = failedItem;
    const currentDate = new Date();
    const failedDate = new Date(date);
    const differenceInMs = currentDate - failedDate;
    // Convert milliseconds to days
    const differenceInDays = differenceInMs / (1000 * 60 * 60 * 24);

    if (!DELIST_NOT_REQUIRED.includes(failedReason) 
      && (differenceInDays < 30) //check if failed date is less than 90 days
    ) {
      try {
        if (market === MARKETS.depop) {
          await depopAPIs.delistItemOnDepopWithInvenId(inventoryId, area, 'retry');
        } else if (market === MARKETS.poshmark) {
          // await poshmarkAPIs.delistItemOnPoshmark(inventoryId, area, 'retry');
        } else if (market === MARKETS.mercari) {
          await mercariAPIs.delistItemOnMercariWithInvenId(inventoryId, area, 'retry');
        } else if (market === MARKETS.ebay) {
          await ebayAPIs.delistItemOnEbayWithInvenId(inventoryId, area, 'retry');
        } else if (market === MARKETS.grailed) {
          await grailedAPIs.delistItemOnGrailedWithInvenId(inventoryId, "soldElsewhere", "", area, 'retry');
        // } else if (market === MARKETS_NOT_SUPPORT.vinted) {
        //   await vintedAPIs.delistItemOnVinted(inventoryId, area, 'retry');
        } else if (market === MARKETS.etsy) {
          await etsyAPIs.delistItemOnEtsyWithInvenId(inventoryId, area, 'retry');
        } else if (market === MARKETS.whatnot) {
          await whatnotAPIs.delistItemOnWhatnotWithInvenId(inventoryId, area, 'retry');
        } else {
          return null; // Return null other cases
        }
        return {itemId, success: true}; // Success, return itemId
      } catch (e) {
        console.log("===== Failed to reDelist delistedFaledItems: ", {market, message: e.message, failedItem});
        return {itemId, success: false, message: e.message}; // Success, return itemId
      }
    }
    notRequiredItemIds.push(itemId); // Push the itemId of the failed item
    return null;
  }, { concurrency: 5 }); // Adjust concurrency as needed

  results.forEach((result, index) => {
    if (result?.success) {
      // If promise is fulfilled, push the value (itemId) to delistedItemIds
      if (result.value !== null) {
        delistedItemIds.push(result.value);
      }
    } else {
      // Handle rejected promises
      if (result?.message) {
        if (DELIST_NOT_REQUIRED.includes(result.message)) {
          // Handle specific error message like 'Not Found'
          notRequiredItemIds.push(failedItems[index].itemId); // Push the itemId of the failed item
        } else {
          newFailedItems.push({...failedItems[index], failedReason: result.message})
        }
      }
    }
  });
  console.log("===== Delist Failed Items detected: ", { market, count: failedItems.length });
  console.log("----- Successfully Delisted delistFailed items: ", { market, count: delistedItemIds.length });
  console.log("----- Delist not required items: ", { market, count: notRequiredItemIds.length });
  console.log("----- New Delist Failed items: ", { market, count: newFailedItems.length });
  await utils.writeJsonToFile(delistedFailedFile, newFailedItems);
  return;
};

exports.runOTL = () => {
  this.scheduleMercariOTL();
  this.scheduleEbayOTL();
  this.scheduleDepopOTL();
}

exports.runFollow = () => {
  this.scheduleWhatnotFollow();
  this.scheduleWhatnotUnFollow();
}

exports.scheduleMercariOTL = async () => {
  while(true) {
    const startTime = Date.now();
    let sql = 'SELECT otl.*,  ma.mcrUserId, ma.name AS mcrUsername, ma.deviceInfo, ma.cookie, ma.accessToken, ma.csrfToken, u.email, u.isTester, u.isTrial ' + 
              'FROM mercari_otl_settings otl LEFT JOIN mercari_accounts ma ON (otl.userId=ma.userId) LEFT JOIN users u ON (otl.userId=u.id) ' + 
              'WHERE otl.enabled=1 AND ma.isExpired=0';
    const [results] = await promisePool.query(sql);
    if (results.length === 0) break;
    const uniqResults = _.shuffle(_.uniqBy(results, 'userId'));
    await Bluebird.map(uniqResults, async (u) => {
    // while(index < uniqResults.length) {
      let { userId, discountPercentage, maxDiscountAllowedPercentage, sendOfferInterval, minLikersForOffer, lastOfferSentAt, mcrUserId, mcrUsername, isTester, isTrial, email } = u;
      
      if (!mcrUserId) {
        return;
      };
      const isAutomationEnabled = await utils.getStatusAutomation(userId, MARKETS.mercari, mcrUsername)
      if (!isAutomationEnabled) {
        return;
      }
      if (!!lastOfferSentAt ) {
        const lastSentDate = new Date(lastOfferSentAt);
        if ((Date.now() - lastSentDate) < 1000 * 60 * 60 * 24 * sendOfferInterval){ // check if less than 3 days
          return;
        }
      };
      const MERCARI_OTL_PLANS = [...SIDEKICK_PLANS, SUBSCRIBE_TYPES.automation]
      const isMercariOTLSubscriber = await utils.isSubscribedAnyPlan(userId, MERCARI_OTL_PLANS);
      if (!isMercariOTLSubscriber && !isTester && !isTrial) {
        return;
      };
      const { success, offeredItemCount, message } = await mercariAPIs.runMercariOTL(userId, mcrUserId, mcrUsername, discountPercentage, maxDiscountAllowedPercentage, minLikersForOffer);
      if (success) {
        console.log("--- Mercari OTL successed:", {email, offeredItemCount});
        if (offeredItemCount){
          sql = 'UPDATE mercari_otl_settings SET lastOfferSentAt=NOW() WHERE userId=?';
          await promisePool.query(sql, [userId]);
        }
      } else {
        if (message === 'User information not found') {
          const title = Strings.mcrRelinkAccountRequired;
          const body = "Your Mercari account " + mcrUsername + " is expired in Crosslisting. Please re-link your Mercari account.";
          utils.sendFCM(userId, title, body, 'mercari_expired', true);
          sql = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE userId=?'
          await promisePool.query(sql, [message, userId]);
        }
        console.error("===== Mercari OTL failed:", {email, message});
      }
      await utils.waitInMilliSec(1000);
    }, {concurrency: 5} );
    const endTime = Date.now();
    if ((endTime - startTime) < 30 * 60 * 1000) {  // 30 mins
      await utils.waitInMilliSec(30 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.scheduleEbayOTL = async () => {
  while(true) {
    const startTime = Date.now();
    let sql = 'SELECT otl.*, u.isTester, u.isTrial FROM ebay_otl_settings otl LEFT JOIN users u ON (otl.userId=u.id) WHERE otl.enabled=1';
    const [results] = await promisePool.query(sql);
    if (results.length === 0) break;
    const uniqResults = _.shuffle(_.uniqBy(results, 'ebayUserId'));
    await Bluebird.map(uniqResults, async (setting) => {
      let { 
        userId, 
        ebayUserId, 
        isTester,
        isTrial
      } = setting;
      if (!ebayUserId) return;
      sql = `SELECT ebayUsername FROM ebay_accounts WHERE ebayUserId=?`;
      const [ebayAccountRows] = await promisePool.query(sql, [ebayUserId]);
      if (ebayAccountRows.length === 0) return;
      const { ebayUsername } = ebayAccountRows[0];
      const isAutomationEnabled = await utils.getStatusAutomation(userId, MARKETS.ebay, ebayUsername)
      if (!isAutomationEnabled) return;
      const isSidekickSubscriber = await utils.isSubscribedAnyPlan(userId, [...SIDEKICK_PLANS, SUBSCRIBE_TYPES.automation]);
      if (!isSidekickSubscriber && !isTester && !isTrial) return;
      try {
        const offeredItems = await ebayAPIs.runEbayOTL(ebayUserId)
        if (offeredItems.length > 0) {
          const userLocalDate = await utils.getUserLocalDate(userId);
          const queris = [];
          const queryParams = [];
          const successOfferedItems = offeredItems.filter(i => !i.error);
          queris.push('UPDATE ebay_otl_settings SET lastOfferSentAt=? WHERE ebayUserId=?')
          queryParams.push([Math.floor(Date.now() / 1000), ebayUserId]);
          if (successOfferedItems.length > 0) {
            queris.push('INSERT INTO ebay_daily_stats (userId, ebayUserId, offers, userLocalDate) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE offers=offers+?')
            queryParams.push([userId, ebayUserId, successOfferedItems.length, userLocalDate, successOfferedItems.length]);
          }
          
          offeredItems.forEach((item) => {
            if (!item.error) {
              queris.push('INSERT INTO ebay_otl_logs (userId, ebayUserId, listedId, title, img, numOfLikers, listingPrice, offerPrice, discountPercentage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
              queryParams.push([userId, ebayUserId, item.listingId, item.title, item.img, item.numOfLikers === 0 ? 1 : item.numOfLikers, item.listingPrice, item.offerPrice, item.discountPercentage]);
              queris.push('INSERT INTO ebay_otl_items (userId, ebayUserId, listedId, title, img, lastOfferSentAt, lastOfferPrice) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE title=?, img=?, lastOfferSentAt=?, lastOfferPrice=?')
              queryParams.push([userId, ebayUserId, item.listingId, item.title, item.img, Math.floor(Date.now() / 1000), parseFloat(item.offerPrice), item.title, item.img, Math.floor(Date.now() / 1000), parseFloat(item.offerPrice)]);
            } else {
              queris.push('INSERT INTO ebay_otl_logs (userId, ebayUserId, listedId, title, img, error) ' + 
                          'SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ebay_otl_logs WHERE ' + 
                          'listedId=? AND error IS NOT NULL AND createdAt >= UTC_DATE() AND createdAt < UTC_DATE() + INTERVAL 1 DAY)');
              queryParams.push([userId, ebayUserId, item.listingId, item.title, item.img, item.error, item.listingId]);
            }
          })
          await promisePool.query(_.join(queris, ';'), _.flatten(queryParams))
        }
      } catch (e) {
        if (!e.message.includes("Your eBay account is expired")
          && !e.message.includes("Cannot find your linked eBay account")
        ) {
          console.error("scheduleEbayOTL err: ", e);
        }
        return;
      }
    }, { concurrency: 5 });
    const endTime = Date.now();
    if ((endTime - startTime) < 30 * 60 * 1000) {  // 30 mins
      await utils.waitInMilliSec(30 * 60 * 1000 - (endTime - startTime));
    }
  }
}

// lock/queue shared by BOTH schedulers (same module file or imported singleton)
const wnUserQueues = new Map();

/**
 * Serializes tasks per key.
 * - Different keys run concurrently
 * - Same key runs strictly one-at-a-time (follow and unfollow share it)
 */
function enqueuePerWnUser(wnUserId, taskFn) {
  const prev = wnUserQueues.get(wnUserId) || Promise.resolve();

  const next = prev
    .catch(() => {}) // don't break the chain if a previous task failed
    .then(taskFn)
    .finally(() => {
      // cleanup only if this promise is still the last queued one
      if (wnUserQueues.get(wnUserId) === next) wnUserQueues.delete(wnUserId);
    });

  wnUserQueues.set(wnUserId, next);
  return next;
}

exports.scheduleWhatnotFollow = async () => {
  while(true) {
    const startTime = Date.now();
    let sql = 'SELECT a.*, u.wnUsername FROM whatnot_automation_settings a LEFT JOIN whatnot_accounts u ON (a.wnUserId=u.wnUserId) WHERE (a.follow=1 OR a.followBack=1)';
    const [results] = await promisePool.query(sql);
    
    const uniqResults = _.shuffle(_.uniqBy(results, 'wnUserId'));
    await Bluebird.map(uniqResults, async (result, index) => {
      const { userId, follow, followBack, wnUserId, wnUsername, unfollow, unfollowWithBlacklist, unfollowByCategories, followBlacklist, followCategories } = result;
      if (!wnUserId) return;
      
      const isAutomationEnabled = await utils.getStatusAutomation(userId, MARKETS.whatnot, wnUsername)
      if (!isAutomationEnabled) return;
      const isSidekickSubscriber = await utils.isSubscribedAnyPlan(userId, [...SIDEKICK_PLANS, SUBSCRIBE_TYPES.automation]);
      const isTester = await utils.isTesterOrTrial(userId);
      if (!isSidekickSubscriber && !isTester) return;
      try {
        await enqueuePerWnUser(wnUserId, async () => {
          await whatnotAPIs.runWhatnotFollow(userId, wnUserId, wnUsername, follow, followBack, unfollow, unfollowWithBlacklist, unfollowByCategories, followBlacklist, followCategories);
        });
      } catch (e) {
        if (!e.message.includes(Strings.wnAccountNotFound)) {
          console.error("===== scheduleWhatnotFollow err: ", e);
        }
        return;
      }
    }, { concurrency: 5 });
    const endTime = Date.now();
    if ((endTime - startTime) < 2 * 60 * 60 * 1000) {  // 120 mins
      await utils.waitInMilliSec(2 * 60 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.scheduleWhatnotUnFollow = async () => {
  while(true) {
    const startTime = Date.now();
    let sql = 'SELECT a.*, u.wnUsername FROM whatnot_automation_settings a LEFT JOIN whatnot_accounts u ON (a.wnUserId=u.wnUserId) WHERE (a.unfollow=1)';
    const [results] = await promisePool.query(sql);
    
    const uniqResults = _.shuffle(_.uniqBy(results, 'wnUserId'));
    await Bluebird.map(uniqResults, async (result, index) => {
      const { userId, wnUserId, wnUsername, unfollow, unfollowWithBlacklist, unfollowByCategories, followBlacklist, followCategories } = result;
      if (!wnUserId) return;
      
      const isAutomationEnabled = await utils.getStatusAutomation(userId, MARKETS.whatnot, wnUsername)
      if (!isAutomationEnabled) return;
      const isSidekickSubscriber = await utils.isSubscribedAnyPlan(userId, [...SIDEKICK_PLANS, SUBSCRIBE_TYPES.automation]);
      const isTester = await utils.isTesterOrTrial(userId);
      if (!isSidekickSubscriber && !isTester) return;
      try {
        await enqueuePerWnUser(wnUserId, async () => {
          await whatnotAPIs.runWhatnotUnFollow(userId, wnUserId, wnUsername, unfollowWithBlacklist, unfollowByCategories, followBlacklist, followCategories);
        });
      } catch (e) {
        if (!e.message.includes(Strings.wnAccountNotFound)) {
          console.error("===== scheduleWhatnotUnFollow err: ", e);
        }
        return;
      }
    }, { concurrency: 5 });
    const endTime = Date.now();
    if ((endTime - startTime) < 2 * 60 * 60 * 1000) {  // 120 mins
      await utils.waitInMilliSec(2 * 60 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.scheduleMercariDailyStatsUpdate = () => {
  schedule.scheduleJob('0 */1 * * *', async() => {
    // run mercari dailyStatsUpdate observer
    const sql = 'SELECT ma.mcrUserId, ma.userId FROM mercari_accounts ma LEFT JOIN subscriptions s ON (ma.userId=s.userId) WHERE ma.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
    'SELECT ma.mcrUserId, ma.userId FROM mercari_accounts ma LEFT JOIN users u ON (ma.userId=u.id) WHERE ma.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
    let [results] = await promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active])
    let accounts = _.uniqBy([...results[0], ...results[1]], 'mcrUserId')
    
    await Bluebird.map(accounts, (acc) => {
      return mercariAPIs.updateMercariDailyStats(acc.userId, acc.mcrUserId);
    }, { concurrency: 5 });
  })
}

exports.scheduleEbayDailyStatsUpdate = async () => {
  schedule.scheduleJob("0 */1 * * *", async () => {
    const sql = 'SELECT eb.ebayUserId, eb.userId FROM ebay_accounts eb LEFT JOIN subscriptions s ON (eb.userId=s.userId) WHERE eb.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?;' + 
                'SELECT eb.ebayUserId, eb.userId FROM ebay_accounts eb LEFT JOIN users u ON (eb.userId=u.id) WHERE eb.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)'
    const [results] = await promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active])
    const accounts = _.uniqBy(_.flatten(results), 'ebayUserId');
    Bluebird.map(accounts, async (acc) => {
      try {
        await ebayAPIs.updateEbayDailyStats(acc.ebayUserId)
      } catch (e) {
        return;
      }
    }, { concurrency: 5 });
  })
}

exports.scheduleWhatnotDailyStatsUpdate = async () => {
  schedule.scheduleJob("0 */1 * * *", async () => {
    const sql = 'SELECT wn.wnUserId, wn.userId FROM whatnot_accounts wn LEFT JOIN subscriptions s ON (wn.userId=s.userId) WHERE wn.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?;' + 
                'SELECT wn.wnUserId, wn.userId FROM whatnot_accounts wn LEFT JOIN users u ON (wn.userId=u.id) WHERE wn.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)'
    const [results] = await promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active])
    const accounts = _.uniqBy(_.flatten(results), 'wnUserId');
    Bluebird.map(accounts, async (acc) => {
      try {
        await whatnotAPIs.updateWhatnotDailyStats(acc.wnUserId)
      } catch (e) {
        return;
      }
    }, { concurrency: 5 });
  })
}

exports.resetDailyLimitForWhanot = () => {
  const rule = new schedule.RecurrenceRule();
  rule.hour = 0;
  rule.minute = 0;
  rule.second = 0;
  rule.tz = "America/New_York";
  schedule.scheduleJob(rule, () => {
    const sql = 'UPDATE whatnot_accounts SET dailyLimit=50 WHERE country=?'
    pool.query(sql, ['ca']);
  });
}

exports.runScheduledListingOnRestart = async () => {
  const sql = 'SELECT * FROM listing_schedule';
  const [results] = await promisePool.query(sql);
  if (results.length === 0) {
    return;
  }
  results.forEach(result => {
    const { inventoryId } = result;
    restAPIs.runScheduledListing(inventoryId);
  });
}

exports.runRecoverImages = async () => {
  let sql = 'SELECT u.id AS userId FROM users u LEFT JOIN subscriptions s ON (u.id=s.userId) WHERE s.subscriptionType IN (?) AND s.status=? AND u.imageRecovered=?; ' + 
            'SELECT id AS userId FROM users WHERE isTester=1 AND imageRecovered=0; ' + 
            'SELECT id AS userId FROM users WHERE isTrial=1 AND imageRecovered=0';
  const [[subscribers, testers, trialUsers]] = await promisePool.query(sql, [CROSSLISTING_ALLOWED_PLANS, SUBSCRIBE_STATUS.active, 0]);
  const affectedUsers = _.uniqBy(_.flatten([subscribers, testers, trialUsers]), 'userId')
  const { exec } = require("child_process");
  Bluebird.map(affectedUsers, async ({ userId }) => {
    let sql = 'SELECT id AS invenId FROM inventory WHERE userId=?';
    const [inventoryIds] = await promisePool.query(sql, [userId]);
    await Bluebird.map(inventoryIds, async ({ invenId }) => {
      const query = "sh undelete.sh crosslisting214541-dev " + 'public/' + process.env.SERVER_ID + "/prod/inventory/" + invenId + "/"
      await new Promise((resolve) => {
        exec(query, (err) => {
          if (err) console.log("Undelete S3 image err: ", err)
          return resolve();
        })
      })
    }, { concurrency: 3 });
    console.error("[Attention] Recovering images for user ", userId, "Done!!!")
    sql = 'UPDATE users SET imageRecovered=1 WHERE id=?'
    pool.query(sql, [userId]);
  }, { concurrency: 1 });
}

exports.runRecoverActionRequiredForPoshmark = async () => {
  let sql = 'SELECT u.id AS userId FROM users u LEFT JOIN subscriptions s ON (u.id=s.userId) WHERE s.subscriptionType IN (?) AND s.status=? AND u.actionRequiredRecovered=?; ' + 
            'SELECT id AS userId FROM users WHERE isTester=1 AND actionRequiredRecovered=0; ' + 
            'SELECT id AS userId FROM users WHERE isTrial=1 AND actionRequiredRecovered=0';
  const [[subscribers, testers, trialUsers]] = await promisePool.query(sql, [CROSSLISTING_ALLOWED_PLANS, SUBSCRIBE_STATUS.active, 0]);
  const affectedUsers = _.uniqBy(_.flatten([subscribers, testers, trialUsers]), 'userId');

  Bluebird.map(affectedUsers, async ({ userId }) => {
    let sql = `SELECT pi.inventoryId, pi.data as marketData, pi.area, pa.pmUserId, i.listedMarkets, i.incompleteMarkets FROM poshmark_inventory as pi JOIN inventory as i ON pi.inventoryId = i.id LEFT JOIN poshmark_accounts as pa ON pi.userId = pa.userID AND pi.area = pa.area WHERE pi.userId=? AND pi.existing=0 AND pi.listedId IS NOT NULL AND pi.listedId!='' AND i.status='active'`;
    const [affectedItems] = await promisePool.query(sql, [userId]);
    console.error("===== Action required Affected Items count:", {userId, count: affectedItems.length});
    let recoveredCount = 0;
    try {
      await Bluebird.map(affectedItems, async ({ inventoryId, marketData, area, pmUserId }) => {
        const jsonData = JSON.parse(marketData ?? "{}");
        const itemDetails = jsonData.itemDetails;
        const prices = jsonData.prices;
        const sizes = jsonData.sizes;
        
        if (!itemDetails || !itemDetails.title) return;
        // console.log("===== itemDetails:", {itemDetails, prices, sizes})
        
        // Search the closet with item's title
        const {data, more} = await poshmarkAPIs.getPoshmarkClosets(pmUserId, "best_match", null, itemDetails.title, 5);
        const optData = data.map(m =>  ({
          id: m.id, 
          title: m.title, 
          description: m.description, 
          price: m.price, 
          brand: m.brand, 
          size_obj: m.size_obj, 
          colors: m.colors
        }));
        // console.log("===== OptData:", optData[0]);
        const matched = optData?.filter(d => {
          let bMatch = d.title == itemDetails.title && d.description == itemDetails.description && d.brand == itemDetails.brand;
          // console.log("------ title, description, brand match:", bMatch)
          if (itemDetails.primaryColor) {
            bMatch = bMatch && (d.colors?.[0]?.name?.toLowerCase() == itemDetails.primaryColor);
            // console.log("------ primary color Match:", bMatch)
          }
          if (itemDetails.secondaryColor) {
            if (d.colors.length == 1) {
              bMatch = bMatch && (d.colors?.[0]?.name?.toLowerCase() == itemDetails.secondaryColor);
            } else {
              bMatch = bMatch && (d.colors?.[1]?.name?.toLowerCase() == itemDetails.secondaryColor);
            }
            // console.log("------ secondary color Match:", bMatch)
          }
          if (sizes && sizes.sizeObj && sizes.sizeObj.id) {
            bMatch = bMatch && (d.size_obj?.id == sizes.sizeObj.id);
            // console.log("------ size Match:", bMatch)
          }
          //// Skip comparing price since it can be updated due to several reasons
          // if (prices && prices.listingPrice) {
          //   bMatch = bMatch && (parseFloat(d.price) == parseFloat(prices.listingPrice));
          // }
          return bMatch;
        })
        // console.log("===== matchedItem:", {title: itemDetails.title, matched});

        if (matched?.length > 0) {
          const itemIds = matched.map(m => m.id);

          // check already existing
          sql = `SELECT * FROM poshmark_inventory WHERE listedId IN ('${itemIds.join("','")}') AND area=? AND existing=1`;
          const [existing] = await promisePool.query(sql, [area]);
          const existingIds = existing.map(e => e.listedId);
          // console.log("===== existing items:", existingIds);
          const toBeMatched = itemIds.filter(i => !existingIds.includes(i));
          console.log("===== items to be matched:", {userId, pmUserId, title: itemDetails.title, inventoryId, toBeMatched});
          if (toBeMatched.length <= 0) return;

          const itemId = toBeMatched[0];
          let queryArr = [];
          let queryParams = [];
          queryArr.push(`UPDATE poshmark_inventory SET listedId=?, existing=1, updatedAt=NOW(), updatedBy="system recover" WHERE inventoryId=? AND area=?`);
          queryParams = [itemId, inventoryId, area];

          queryArr.push('UPDATE inventory SET actionRequired=0 WHERE id=?');
          queryParams = [...queryParams, inventoryId];
          // console.error("======= Updating Query:", {queryArr, queryParams})
          await promisePool.query(_.join(queryArr, ';'), queryParams);
          recoveredCount = recoveredCount + 1;
          return;
        }
      }, { concurrency: 3 });

      sql = 'UPDATE users SET actionRequiredRecovered=1 WHERE id=?'
      pool.query(sql, [userId]);
    } catch(e) {
      console.error(e, { userId, method: 'runRecoverActionRequiredForPoshmark' });
      return;
    }
    console.error("[Attention] Recovering action required items for user:", userId, "Done!!!", "Recoverd Count:", recoveredCount);
  }, { concurrency: 1 });
}

exports.runRecoverActionRequiredForEbay = async () => {
  let sql = 'SELECT u.id AS userId FROM users u LEFT JOIN subscriptions s ON (u.id=s.userId) WHERE s.subscriptionType IN (?) AND s.status=? AND u.eBayLinkRecovered=?; ' + 
            'SELECT id AS userId FROM users WHERE isTester=1 AND eBayLinkRecovered=0; ' + 
            'SELECT id AS userId FROM users WHERE isTrial=1 AND eBayLinkRecovered=0';
  const [[subscribers, testers, trialUsers]] = await promisePool.query(sql, [CROSSLISTING_ALLOWED_PLANS, SUBSCRIBE_STATUS.active, 0]);
  const affectedUsers = _.uniqBy(_.flatten([subscribers, testers, trialUsers]), 'userId');

  // Utility to check existing ebay_inventory by listedId array (parameterized)
  const getExistingListedIds = async (listedIds) => {
    if (!listedIds || listedIds.length === 0) return [];
    const sql = `SELECT listedId FROM ebay_inventory WHERE listedId IN (?) AND existing = 1`;
    const [existingRows] = await promisePool.query(sql, [listedIds]);
    return existingRows.map(r => r.listedId);
  };

  const processCountry = async (userId, { area, listedPattern, country }) => {
    // Select inventory items for user that declare the eBay market but have no ebay_inventory record for that area
    const itemsSql = `
      SELECT i.*
        FROM inventory i
      LEFT JOIN ebay_inventory ei ON ei.inventoryId = i.id AND ei.area = ?
        WHERE i.listedMarkets LIKE ?
          AND i.status = 'active'
          AND i.createdAt > ?
          AND i.userId = ?
          AND ei.inventoryId IS NULL
    `;
    // hard-coded cutoff date from your original code; consider making it config
    const cutoffDate = '2025-01-01';

    const [affectedItems] = await promisePool.query(itemsSql, [area, listedPattern, cutoffDate, userId]);
    if (!affectedItems || affectedItems.length === 0) return 0;

    // get ebay account for the country
    const [ebAccounts] = await promisePool.query(`SELECT * FROM ebay_accounts WHERE userId = ? AND country = ?`, [userId, country]);
    if (!ebAccounts || ebAccounts.length === 0) {
      // console.log(`===== No ebay account for user ${userId} country ${country}`);
      throw new Error(`===== No ebay account for user ${userId} country ${country}`)
      // return 0;
    }
    const { ebayUserId } = ebAccounts[0];
    if (!ebayUserId) {
      // console.log(`===== Empty ebayUserId for user ${userId} country ${country}`);
      throw new Error(`===== Empty ebayUserId for user ${userId} country ${country}`)
      // return 0;
    }

    console.error("===== Ebay Broken link Items count:", { userId, country, count: affectedItems.length });

    let recoveredForCountry = 0;

    await Bluebird.map(affectedItems, async (item) => {
      const { id: inventoryId, title, listedMarkets } = item;
      if (!title) return; // skip items without title

      // Try to search user's closet/listings by title. We cap search to 50 as before
      // getEbaySearchList signature: (ebayUserId, title, offset, limit)
      let searchResp;
      try {
        searchResp = await ebayAPIs.getEbaySearchList(ebayUserId, title, 0, 50);
      } catch (err) {
        console.error('getEbaySearchList error', { userId, ebayUserId, title, err });
        return;
      }
      const { itemSummaries = [] } = searchResp || {};

      // Map into normalized structure (skip items without image)
      const optData = itemSummaries
        .map(it => {
          if (!it || !it.image?.imageUrl) return null;
          return {
            id: it.legacyItemId,
            title: it.title,
            pictureDetails: { PictureURL: it.image.imageUrl },
            sellingStatus: { ConvertedCurrentPrice: it.price?.value, Currency: it.price?.currency }
          };
        })
        .filter(Boolean);

      if (!optData.length) return;
      // console.log("===== OptData:", optData[0], {title});

      // match by title (exact match as original code)
      // const matched = optData.filter(d => d.title === title);
      const matched = optData
      ;
      // Note: original code logged itemDetails.title which was undefined; use title
      // console.log("===== matchedItem:", { title, matchedCount: matched.length });

      if (!matched.length) return;

      const itemIds = matched.map(m => m.id);

      // Remove already-existing listedIds
      const existingIds = await getExistingListedIds(itemIds);
      const toBeMatched = itemIds.filter(i => !existingIds.includes(i));
      // console.log("===== items to be matched:", { userId, ebayUserId, title, inventoryId, toBeMatched });

      if (!toBeMatched.length) return;

      const chosenListedId = toBeMatched[0];

      // Use a transaction to insert ebay_inventory and update inventory.actionRequired atomically if your DB supports it
      // If you don't want transactions, you can just run the two statements sequentially.
      const conn = await promisePool.getConnection();
      try {
        await conn.beginTransaction();

        const insertSql = `
          INSERT INTO ebay_inventory
            (inventoryId, userId, data, listedId, importedAs, existing, categoryName, colorName, sizeName, conditionName, area, updatedAt, updatedBy)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), "system recover")
        `;
        const insertParams = [inventoryId, userId, null, chosenListedId, null, 1, '', '', '', '', area];
        await conn.query(insertSql, insertParams);

        const updateSql = `UPDATE inventory SET actionRequired = 0 WHERE id = ?`;
        await conn.query(updateSql, [inventoryId]);

        await conn.commit();
        recoveredForCountry += 1;
      } catch (err) {
        await conn.rollback();
        console.error('Transaction failed for user/item', { userId, inventoryId, err });
      } finally {
        conn.release();
      }
    }, { concurrency: 1 });

    return recoveredForCountry;
  };

  Bluebird.map(affectedUsers, async ({ userId }) => {
    let recoveredTotalForUser = 0;
    try {
      // process US then CA
      recoveredTotalForUser += await processCountry(userId, { area: 'us', listedPattern: '%eBay_us%', country: 'us' });
      recoveredTotalForUser += await processCountry(userId, { area: 'ca', listedPattern: '%eBay_ca%', country: 'ca' });
      console.error("[Attention] Recovering eBay broken link items for user:", userId, "Done!!!", "Recovered Count:", recoveredTotalForUser);

      // Mark user as recovered 
      try {
        await promisePool.query('UPDATE users SET eBayLinkRecovered = 1 WHERE id = ?', [userId]);
      } catch (err) {
        console.error('Failed to update eBayLinkRecovered for user', userId, err);
      }
    } catch (err) {
      console.error('===== Error processing Ebay broken link for user:', { userId, err });
      // continue to next user
    }
  }, { concurrency: 1 });
}

exports.scheduleRemoveOldAssets = async () => {
  const deleteIfOld = async (itemPath, stats, maxAge) => {
    const modifiedTime = new Date(stats.mtime).getTime();
    if (Date.now() - modifiedTime <= maxAge) {
      return;
    }
    if (stats.isDirectory()) {
      await fs.rm(itemPath, { recursive: true, force: true })
    } else {
      await fs.unlink(itemPath)
    }
  }


  schedule.scheduleJob("0 4 * * *", async () => {
    const invenDir = "public/assets/inventory";
    const logDir = "logs"
    const tmpDir = "/tmp";
    const [assets, logs, tmps] = await Promise.all([fs.readdir(invenDir), fs.readdir(logDir), fs.readdir(tmpDir)]);
    Bluebird.map(assets, async asset => {
      try {
        const itemPath = path.join(invenDir, asset)
        const assetStat = await fs.stat(itemPath)
        await deleteIfOld(itemPath, assetStat, 2 * 24 * 60 * 60 * 1000);
      } catch (e) {
        console.error("Removing old asset err: ", e) 
      }
    }, { concurrency: 10 })

    Bluebird.map(logs, async (log) => {
      try {
        const logPath = path.join(logDir, log)
        const logFileStat = await fs.stat(logPath);
        await deleteIfOld(logPath, logFileStat, 15 * 24 * 60 * 60 * 1000);
      } catch (e) {
        console.error("Removing old logs err: ", e) 
      }
    }, { concurrency: 10 });

    Bluebird.map(tmps, async (tmp) => {
      try {
        const tmpPath = path.join(tmpDir, tmp)
        const tmpFileStat = await fs.stat(tmpPath);
        await deleteIfOld(tmpPath, tmpFileStat, 1 * 24 * 60 * 60 * 1000);
      } catch (e) {
        console.error("Removing old tmp err: ", e) 
      }
    }, { concurrency: 10 });
  })
}

exports.scheduleBackupDatabase = () => {
  //backup database every day at 12:00 AM
  const rule = new schedule.RecurrenceRule();
  rule.hour = [0, 12]; // run at 12:00 AM and 12:00 PM
  rule.minute = 0;
  rule.second = 0;
  rule.tz = "America/New_York";
  schedule.scheduleJob(rule, async () => {
    await utils.backupDBintoSql()
  });
}

exports.scheduleDepopOTL = async () => {
  while(true) {
    const startTime = Date.now();
    let sql = 'SELECT otl.*, u.isTester, u.isTrial FROM depop_otl_settings otl LEFT JOIN depop_accounts da ON (otl.dpUserId=da.dpUserId) LEFT JOIN users u ON (otl.userId=u.id) WHERE otl.enabled=1 AND da.isExpired=0';
    const [results] = await promisePool.query(sql);
    if (results.length === 0) break;
    const uniqResults = _.shuffle(_.uniqBy(results, 'dpUserId'));
    await Bluebird.map(uniqResults, async (setting) => {
      let { 
        userId, 
        dpUserId, 
        isTester,
        isTrial
      } = setting;
      if (!dpUserId) return;
      sql = `SELECT username FROM depop_accounts WHERE dpUserId=?`;
      const [depopAccountRows] = await promisePool.query(sql, [dpUserId]);
      if (depopAccountRows.length === 0) return;
      const { username } = depopAccountRows[0];
      const isAutomationEnabled = await utils.getStatusAutomation(userId, MARKETS.depop, username)
      if (!isAutomationEnabled) return;
      const isSidekickSubscriber = await utils.isSubscribedAnyPlan(userId, [...SIDEKICK_PLANS, SUBSCRIBE_TYPES.automation]);
      if (!isSidekickSubscriber && !isTester && !isTrial) return;
      try {
        const offeredItems = await depopAPIs.runDepopOTL(dpUserId)
        if (offeredItems.length > 0) {
          const queris = [];
          const queryParams = [];
          queris.push('UPDATE depop_otl_settings SET lastOfferSentAt=NOW() WHERE dpUserId=?')
          queryParams.push([dpUserId]);
          
          const successOfferedItems = offeredItems.filter(i => !i.error);
          const userLocalDate = await utils.getUserLocalDate(userId);
          if (successOfferedItems.length > 0) {
            queris.push('INSERT INTO depop_daily_stats (userId, dpUserId, offers, userLocalDate) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE offers=offers+?')
            queryParams.push([userId, dpUserId, successOfferedItems.length, userLocalDate, successOfferedItems.length]);
          }
          
          offeredItems.forEach((item) => {
            if (!item.error) {
              // Skip logging if Individual Escalation already created logs (it inserts per-liker logs directly)
              if (item.individualEscalation) {
                // Individual Escalation already created detailed logs in runDepopOTL, skip scheduler logging
                return;
              }
              
              // Only log if there were actually new likers who received the offer
              if (item.newLikersCount > 0) {
                // Note: depop_otl_logs does not have offerExpiresAt column; we only store it in depop_otl_items
                // Note: depop_otl_items is already updated in runDepopOTL with offer tracking data
                // Use sentAt timestamp (actual time offer was sent) instead of letting DB use CURRENT_TIMESTAMP
                // Truncate title to fit VARCHAR(255) column
                const truncatedTitle = item.title ? item.title.substring(0, 255) : null;
                queris.push('INSERT INTO depop_otl_logs (userId, dpUserId, listedId, title, img, numOfLikers, listingPrice, offerPrice, discountPercentage, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
                queryParams.push([userId, dpUserId, item.listedId, truncatedTitle, item.img, item.numOfLikers, item.listingPrice, item.offerPrice, item.discountPercentage, item.sentAt || new Date()]);
              }
            } else {
              // Use sentAt timestamp (actual time error occurred) for error logs too
              // Truncate title to fit VARCHAR(255) column
              const truncatedTitle = item.title ? item.title.substring(0, 255) : null;
              queris.push('INSERT INTO depop_otl_logs (userId, dpUserId, listedId, title, img, numOfLikers, error, createdAt) ' +
                           'SELECT ?, ?, ?, ?, ?, ?, ?, ? ' +
                           'WHERE NOT EXISTS ( ' +
                              'SELECT 1 FROM depop_otl_logs ' +
                              'WHERE listedId = ? ' +
                              'AND error IS NOT NULL ' +
                              'AND createdAt >= UTC_DATE() ' +
                              'AND createdAt < UTC_DATE() + INTERVAL 1 DAY' +
              ')');
              queryParams.push([
                userId,
                dpUserId,
                item.listedId,
                truncatedTitle,
                item.img,
                item.numOfLikers ?? 0,
                item.error,
                item.sentAt || new Date(), // Use actual time when error occurred
                item.listedId
              ]);

            }
          })
          await promisePool.query(_.join(queris, ';'), _.flatten(queryParams))
        }

      } catch (e) {
        if (!e.message.includes(Strings.dpAccountExpired)
          && !e.message.includes(Strings.dpAccountNotFound)
          && !e.message.includes(Strings.dpOTLSettingNotFound)
        ) {
          console.error("scheduleDepopOTL err: ", e);
        }
        return;
      }
      const RandomDelay = Math.floor(Math.random() * 6001) + 4000;
      await utils.waitInMilliSec(RandomDelay); 
    }, { concurrency: 5 });
    const endTime = Date.now();
    if ((endTime - startTime) < 30 * 60 * 1000) {  // 30 minutes
      await utils.waitInMilliSec(30 * 60 * 1000 - (endTime - startTime));
    }
  }
}

exports.scheduleCleanDepopOTLLogs = () => {
  // Clean depop_otl_logs older than 24 hours, runs every hour
  schedule.scheduleJob("0 * * * *", async () => {
    try {
      const batchSize = 1000;
      let totalDeleted = 0;
      let deletedInBatch;

      do {
        const sql = `
          DELETE FROM depop_otl_logs 
          WHERE createdAt < NOW() - INTERVAL 24 HOUR
          LIMIT ?
        `;
        const [result] = await promisePool.query(sql, [batchSize]);
        deletedInBatch = result.affectedRows;
        totalDeleted += deletedInBatch;
      } while (deletedInBatch === batchSize);

      if (totalDeleted > 0) {
        console.log(`scheduleCleanDepopOTLLogs: Deleted ${totalDeleted} old logs`);
      }
    } catch (e) {
      console.error("scheduleCleanDepopOTLLogs err:", e);
    }
  });
}

exports.scheduleUpdateDepopDailyStats = async () => {
  schedule.scheduleJob("0 */1 * * *", async () => {
    const sql = 'SELECT da.dpUserId, da.userId FROM depop_accounts da LEFT JOIN subscriptions s ON (da.userId=s.userId) WHERE da.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?;' + 
                'SELECT da.dpUserId, da.userId FROM depop_accounts da LEFT JOIN users u ON (da.userId=u.id) WHERE da.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)'
    const [results] = await promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active])
    const accounts = _.uniqBy(_.flatten(results), 'dpUserId');
    Bluebird.map(accounts, async (acc) => {
      try {
        await depopAPIs.updateDepopDailyStats(acc.userId, acc.dpUserId)
      } catch (e) {
        return;
      }
    }, { concurrency: 5 });
  })
}

exports.scheduleCleanDepopDailyStats = () => {
  // Clean depop_daily_stats older than 30 days, runs daily at 3 AM
  schedule.scheduleJob("0 3 * * *", async () => {
    try {
      const batchSize = 1000;
      let totalDeleted = 0;
      let deletedInBatch;

      do {
        const sql = `
          DELETE FROM depop_daily_stats 
          WHERE userLocalDate < DATE_SUB(CURDATE(), INTERVAL 30 DAY)
          LIMIT ?
        `;
        const [result] = await promisePool.query(sql, [batchSize]);
        deletedInBatch = result.affectedRows;
        totalDeleted += deletedInBatch;
      } while (deletedInBatch === batchSize);

      if (totalDeleted > 0) {
        console.log(`scheduleCleanDepopDailyStats: Deleted ${totalDeleted} old stats`);
      }
    } catch (e) {
      console.error("scheduleCleanDepopDailyStats err:", e);
    }
  });
}
