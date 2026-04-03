"use strict"
const md5 = require('md5');
const fs = require('fs-extra');
const multiparty = require('multiparty');
const _ = require('lodash');
const { pool, promisePool } = require('../db_connection');
const { 
  LISTING_STATUS, 
  MARKETS, 
  MARKETS_NOT_SUPPORT,
  LIKE_SUPPORT_MARKETS, 
  SUBSCRIBE_TYPES, 
  SUPPORTED_AREAS, 
  AFFILIATE_TYPE, 
  COMMISSION_TYPE, 
  SUBSCRIBE_STATUS, 
  IMAGE_EXTENSIONS, 
  VIDEO_EXTENSIONS,
  OLD_CL_PACKAGES, 
  MERGED_PACKAGES, 
  RELISTING_ALLOWED_PLANS, 
  MAINTENANCE_ALLOWED_PLANS,
  FUTURE_RELISTING_IN_DAYS,
  CROSSLISTING_ALLOWED_PLANS,
  POSHMARK_DELIST_DELAY,
  STORAGE_SERVICES
} = require('../consts');
const utils = require('../utils');
const stripeAPIs = require('../stripe_apis');
const poshmarkAPIs = require('../poshmark_apis');
const mercariAPIs = require('../mercari_apis');
const depopAPIs = require('../depop_apis');
const ebayAPIs = require('../ebay_apis');
const grailedAPIs = require('../grailed_apis');
const vintedAPIs = require('../vinted_apis');
const etsyAPIs = require('../etsy_apis');
const shopifyAPIs = require('../shopify_apis');
const whatnotAPIs = require('../whatnot_apis');
const axios = require('axios');
const { Strings } = require('../strings');
const moment = require('moment');
const BluebirdPromise = require("bluebird");
const schedule = require('node-schedule');
const Cryptr = require('cryptr');
const stripe = require('stripe')(process.env.CL_STRIPE_SECRET_KEY);
const stripeCryptr = new Cryptr(process.env.STRIPE_CRYPTR_KEY)
const pskStripe = require('stripe')(stripeCryptr.decrypt(process.env.PSK_STRIPE_SECRET_KEY));
const { v4: uuidv4 } = require('uuid');
const ffmpeg = require('fluent-ffmpeg');
const { Worker } = require('worker_threads');
const Bluebird = require('bluebird');
const sharp = require('sharp');
const { distance } = require('fastest-levenshtein');

const invalidInventoriesJobs = new Map();
const INVALID_INVENTORIES_JOB_TTL_MS = 30 * 60 * 1000;

exports.userRegister = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['fullName', 'username', 'sCusId', 'email', 'password']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { fullName, username, email, sCusId, password, referralCode, referredCode} = req.body;
  let sql = 'INSERT INTO users (fullName, username, email, password, sCusId, referralCode, referredCode, totalCount) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' + 
            'ON DUPLICATE KEY UPDATE fullName=?, username=?, password=?, sCusId=?, referralCode=?, referredCode=?, totalCount=?';
  let queryParams = [fullName, username, email, password, sCusId, referralCode, referredCode, 50, fullName, username, password, sCusId, referralCode, referredCode, 50];
  pool.query(sql, queryParams, (err, result) => {
    if (err) throw err;
    return res.json({ success: true, data: { id: result.insertId } });
  });
}

exports.getPoshmarkAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT area, fullname, username, email, pmUserId, userImg, isExpired FROM poshmark_accounts WHERE userId=?';
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null, ca: null, gb: null})
      res(Object.fromEntries(results.map(result => [result.area.toLowerCase(), result])))
    });
  })
}

exports.getMercariAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT mcrUserId, name, photo, ivCode, email, isExpired FROM mercari_accounts WHERE userId=?';
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null})
      res({us: results[0]});
    });
  })
}

exports.getDepopAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT dpUserId, username, country, firstName, lastName, token, img, isExpired FROM depop_accounts WHERE userId=?';
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null, ca: null, gb: null})
      res(Object.fromEntries(results.map(result => {
        const { dpUserId, username, country, firstName, lastName, token, img, isExpired } = result;
        return [country.toLowerCase(), { userInfo: { dpUserId, username, country, firstName, lastName, picture: img, isExpired }, token }]
      })))
    });
  })
}

exports.getEbayAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT id, ebayUserId, ebayUsername, siteId, refreshToken, isExpired FROM ebay_accounts WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null, ca: null, gb: null})
      const getAreaFromSiteId = (siteId) => {
        switch(siteId){
          case 0:
            return "us";
          case 2:
            return 'ca';
          case 3:
            return 'gb';
          default:
            return 'us'; 
        }
      }
      res(Object.fromEntries(results.map(result => {
        const { id, ebayUserId, ebayUsername, siteId, refreshToken, isExpired } = result;
        return [getAreaFromSiteId(siteId), { id, ebayUserId, ebayUsername, siteId, refreshToken, isExpired }];
      })))
    });
  })
}

exports.getKidizenAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT id, kzUserId, username, fullName, img, email, isExpired FROM kidizen_accounts WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null})
      res({us: results[0]});
    });
  })
}

exports.getGrailedAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT id, gdUserId, gdUsername, email, img, country, isExpired FROM grailed_accounts WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null, ca: null, gb: null})
      res(Object.fromEntries(results.map(result => [result.country.toLowerCase(), result])))
    });
  })
}

exports.getVintedAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT id, vdUserId, vdUsername, email, country, isExpired FROM vinted_accounts WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null, ca: null, gb: null})
      res(Object.fromEntries(results.map(result => [result.country.toLowerCase(), result])))
    });
  })
}

exports.getEtsyAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT id, etUserId, etUsername, email, img, country, isExpired FROM etsy_accounts WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null, ca: null, gb: null})
      res(Object.fromEntries(results.map(result => [result.country.toLowerCase(), result])))
    });
  })
}

exports.getShopifyAccount = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT id, shUserId, shUsername, shDomain, email, country, isExpired FROM shopify_accounts WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length === 0) return res({us: null, ca: null, gb: null})
      res(Object.fromEntries(results.map(result => [result.country.toLowerCase(), result])))
    });
  })
}

exports.getWhatnotAccount = async (userId) => {
  const sql = 'SELECT id, wnUserId, wnUsername, email, country, isExpired FROM whatnot_accounts WHERE userId=?'
  const [whatnots] = await promisePool.query(sql, [userId]);
  if (whatnots.length === 0) return { us: null, ca: null, gb: null }
  return Object.fromEntries(whatnots.map(whatnot => [whatnot.country.toLowerCase(), whatnot]))
}

exports.getVendooAccount = (userId) => {
    return new Promise((res) => {
      const sql = 'SELECT id, voUserId, username, email, isExpired FROM vendoo_accounts WHERE userId=?'
      pool.query(sql, [userId], (err, results) => {
        if (err) throw err;
        if(results.length === 0) return res({imports: null})
        res({imports: results[0]});
      });
    })
}

exports.getAllAccounts = async (userId) => {
    try {
      const [
        pmResp, 
        ebResp, 
        mcrResp, 
        dpResp, 
        wnResp,
        gdResp, 
        etResp, 
        // kdResp, 
        // vdResp, 
        // shResp, 
        // voResp
      ] = await Promise.all([
        this.getPoshmarkAccount(userId), 
        this.getEbayAccount(userId), 
        this.getMercariAccount(userId), 
        this.getDepopAccount(userId), 
        this.getWhatnotAccount(userId),
        this.getGrailedAccount(userId), 
        this.getEtsyAccount(userId), 
        // this.getKidizenAccount(userId), 
        // this.getVintedAccount(userId), 
        // this.getShopifyAccount(userId), 
        // this.getVendooAccount(userId)
      ])
      return { 
        poshmark: pmResp, 
        ebay: ebResp, 
        mercari: mcrResp, 
        depop: dpResp, 
        whatnot: wnResp,
        grailed: gdResp,
        etsy: etResp,
        // kidizen: kdResp,
        // vinted: vdResp,
        // shopify: shResp,
        // vendoo: voResp,
      } 
    } catch (e) {
      console.log(e)
      return null
    }
  }

exports.getUserDetails = async (req, res) => {
  const { userId, email } = req.query;
  if (!userId && !email) {
    return res.status(400).json({ success: false, message: "User id or email is required field." })
  }
  let sql;
  let queryParams = [];
  if (email) {
    sql = 'SELECT * FROM users WHERE email=?'
    queryParams = [email];
  } else if (userId) {
    sql = 'SELECT * FROM users WHERE id=?'
    queryParams = [userId];
  }
  pool.query(sql, queryParams, (err, results) => {
    if (err) throw err;
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.userNotFound });
    const userInfo = results[0];
    delete userInfo.password;
    return res.json({ success: true, data: userInfo });
  });
}

exports.updateUserCountryAndCity = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'country', 'city']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, country, city } = req.body;
  const sql = 'UPDATE users SET country=?, city=? WHERE id=?'
  pool.query(sql, [country, city, userId], (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
}

exports.disconnectPoshmark = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['pmUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { pmUserId, enableRestore, area, username, userId } = req.body;
  let sql = 'SELECT * FROM poshmark_accounts WHERE pmUserId=?; SELECT id, pmUserId FROM observers WHERE pmUserId LIKE ?';
  pool.query(sql, [pmUserId, `%${pmUserId}%`], async (err, results) => {
    if (err) throw err;

    if (!enableRestore && userId && area && username) {
      await utils.deletePausedAccount({ userId, area, username }, MARKETS.poshmark);
    }

    if (results[0].length === 0) {
      return res.json({ success: true });
    }

    if (enableRestore && results[0][0]) {
      await utils.saveToPausedAccount(results[0][0], MARKETS.poshmark);
    } 

    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.pmUserId, null, pmUserId, "pmUserId")
    sql = 'DELETE FROM poshmark_accounts WHERE pmUserId=?;' + observerSql;
    pool.query(sql, [pmUserId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectMercari = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['mcrUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { mcrUserId, enableRestore, userId:clUserId , area, username } = req.body;
  let sql = 'SELECT * FROM mercari_accounts WHERE mcrUserId=?; SELECT id, mcrUserId FROM observers WHERE mcrUserId LIKE ?'
  pool.query(sql, [mcrUserId, `%${mcrUserId}%`], async (err, results) => {
    if (err) throw err;

    if (!enableRestore && clUserId && area && username) {
      await utils.deletePausedAccount({ userId: clUserId, area, name: username }, MARKETS.mercari);
    }

    if (results[0].length === 0) {
      return res.json({ success: true });
    }

    if (enableRestore && results[0][0]) {
      await utils.saveToPausedAccount(results[0][0], MARKETS.mercari);
    }

    sql = 'SELECT name, userId FROM mercari_accounts WHERE mcrUserId=?';

    const [resultsName] = await promisePool.query(sql, [mcrUserId]);

    const { userId, name } = resultsName[0]

    if (name) {

      await utils.updateStatusAutomation(userId, MARKETS.mercari, name, false)
    
    }

    await utils.logDisconnectAccount(req, clUserId, MARKETS.mercari);
    
    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.mcrUserId, null, mcrUserId, "mcrUserId")
    sql = 'DELETE FROM mercari_accounts WHERE mcrUserId=?;' + observerSql;
    pool.query(sql, [mcrUserId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectDepop = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['depopId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { depopId, enableRestore, userId, username, area } = req.body;

  let sql = 'SELECT * FROM depop_accounts WHERE dpUserId=?; SELECT id, dpUserId FROM observers WHERE dpUserId LIKE ?'
  pool.query(sql, [depopId, `%${depopId}%`], async (err, results) => {
    if (err) throw err;

    if (!enableRestore && userId && area && username) {
      await utils.deletePausedAccount({ userId, area, username }, MARKETS.depop);
    }

    if (results[0].length === 0) return res.json({ success: true });

    if (enableRestore && results[0][0]) {
      await utils.saveToPausedAccount(results[0][0], MARKETS.depop);
    }

    await utils.logDisconnectAccount(req, userId, MARKETS.depop);

    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.dpUserId, null, depopId, "dpUserId")
    sql = 'DELETE FROM depop_accounts WHERE dpUserId=?;' + observerSql;
    pool.query(sql, [depopId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectEbay = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['eBayId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { eBayId, enableRestore,  userId:clUserId, username, area } = req.body;
  let sql = 'SELECT * FROM ebay_accounts WHERE ebayUserId=?;SELECT id, ebayUserId FROM observers WHERE ebayUserId LIKE ?'
  pool.query(sql, [eBayId, `%${eBayId}%`], async (err, results) => {
    if (err) throw err;

    if (!enableRestore && clUserId && area && username) {
      await utils.deletePausedAccount({ userId: clUserId, area, ebayUsername: username }, MARKETS.ebay);
    }

    if (results[0].length === 0) return res.json({ success: true });

    if (enableRestore && results[0][0]) {
      await utils.saveToPausedAccount(results[0][0], MARKETS.ebay);
    }

    sql = 'SELECT ebayUsername, userId FROM ebay_accounts WHERE ebayUserId=?';

    const [resultsName] = await promisePool.query(sql, [eBayId]);

    const { userId, ebayUsername } = resultsName[0]

    if (ebayUsername && userId) {
      await utils.updateStatusAutomation(userId, MARKETS.ebay, ebayUsername, false)
    }
    await utils.logDisconnectAccount(req, clUserId, MARKETS.ebay);

    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[0]?.id, results[0]?.ebayUserId, null, eBayId, "ebayUserId")
    sql = 'DELETE FROM ebay_accounts WHERE ebayUserId=?;' + observerSql
    pool.query(sql, [eBayId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectKidizen = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['kzUsername']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { kzUsername } = req.body;
  let sql = 'SELECT * FROM kidizen_accounts WHERE username=?; SELECT id, kzUsername FROM observers WHERE kzUsername LIKE ?'
  pool.query(sql, [kzUsername, `%${kzUsername}%`], (err, results) => {
    if (err) throw err;
    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.kzUsername, null, kzUsername, "kzUsername")
    sql = 'DELETE FROM kidizen_accounts WHERE username=?;' + observerSql
    pool.query(sql, [kzUsername], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectGrailed = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['gdUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { gdUserId, enableRestore, userId, area, username } = req.body;
  let sql = 'SELECT * FROM grailed_accounts WHERE gdUserId=?; SELECT id, gdUserId FROM observers WHERE gdUserId LIKE ?'
  pool.query(sql, [gdUserId, `%${gdUserId}%`], async(err, results) => {
    if (err) throw err;

    if (!enableRestore && userId && area && username) {
      await utils.deletePausedAccount({ userId, area, gdUsername: username }, MARKETS.grailed);
    }

    if (results[0].length === 0) return res.json({ success: true });

    if (enableRestore && results[0][0]) {
      await utils.saveToPausedAccount(results[0][0], MARKETS.grailed);
    }
    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.gdUserId, null, gdUserId, "gdUserId")
    sql = 'DELETE FROM grailed_accounts WHERE gdUserId=?;' + observerSql
    pool.query(sql, [gdUserId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectVinted = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['vdUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { vdUserId } = req.body;
  let sql = 'SELECT * FROM vinted_accounts WHERE vdUserId=?; SELECT id, vdUserId FROM observers WHERE vdUserId LIKE ?'
  pool.query(sql, [vdUserId, `%${vdUserId}%`], (err, results) => {
    if (err) throw err;
    
    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.vdUserId, null, vdUserId, "vdUserId")
    sql = 'DELETE FROM vinted_accounts WHERE vdUserId=?;' + observerSql
    pool.query(sql, [vdUserId, vdUserId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectEtsy = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['etUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { etUserId, enableRestore, userId, area, username } = req.body;
  let sql = 'SELECT * FROM etsy_accounts WHERE etUserId=?; SELECT id, etUserId FROM observers WHERE etUserId LIKE ?'
  pool.query(sql, [etUserId, `%${etUserId}%`], async (err, results) => {
    if (err) throw err;

    if (!enableRestore && userId && area && username) {
      await utils.deletePausedAccount({ userId, area, etUsername: username }, MARKETS.etsy);
    }

    if (results[0].length === 0) return res.json({ success: true });


    if (enableRestore && results[0][0]) {
      await utils.saveToPausedAccount(results[0][0], MARKETS.etsy);
    }
 
    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.etUserId, null, etUserId, "etUserId")
    sql = 'DELETE FROM etsy_accounts WHERE etUserId=?;' + observerSql
    pool.query(sql, [etUserId, etUserId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectShopify = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['shUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { shUserId } = req.body;
  let sql = 'SELECT * FROM shopify_accounts WHERE shUserId=?; SELECT id, shUserId FROM observers WHERE shUserId LIKE ?'
  pool.query(sql, [shUserId, `%${shUserId}%`], (err, results) => {
    if (err) throw err;
    
    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.shUserId, null, shUserId, "shUserId")
    sql = 'DELETE FROM shopify_accounts WHERE shUserId=?;' + observerSql
    pool.query(sql, [shUserId, shUserId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.disconnectWhatnot = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['wnUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { wnUserId, enableRestore, userId, area, username } = req.body;
  let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?; SELECT id, wnUserId FROM observers WHERE wnUserId LIKE ?'
  pool.query(sql, [wnUserId, `%${wnUserId}%`], async (err, results) => {
    if (err) throw err;

    if (!enableRestore && userId && area && username) {
      await utils.deletePausedAccount({ userId, area, wnUsername: username }, MARKETS.whatnot);
    }

    if (results[0].length === 0) return res.json({ success: true });

    if (enableRestore && results[0][0]) {
      await utils.saveToPausedAccount(results[0][0], MARKETS.whatnot);
    }

    const observerSql = utils.getUpdateObserverQueryFromOldMarketId(results[1]?.[0]?.id, results[1]?.[0]?.wnUserId, null, wnUserId, "wnUserId")
    sql = 'DELETE FROM whatnot_accounts WHERE wnUserId=?; ' + observerSql;
    pool.query(sql, [wnUserId, wnUserId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    })
  });
}

exports.disconnectVendoo = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['voUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { voUserId } = req.body;
    let sql = 'DELETE FROM vendoo_accounts WHERE voUserId=?;'
    pool.query(sql, [voUserId], (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
}

exports.saveInventory = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'primaryDetails', 'secondaryDetails', 'assetNames', 'incompleteMarkets', 'status']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { userId, invenId, primaryDetails, secondaryDetails, assetNames, incompleteMarkets, status} = req.body;
  const { title, description, brand, condition, primaryColor, secondaryColor, listingPrice, originPrice, soldPrice, currency} = primaryDetails;
  const { costPrice, sku, upc, rnNumber, tags, internalNotes, purchasePrice, itemHandlingCost, itemAdditionalCost, itemLocation, itemPurchaseDate } = secondaryDetails;
  if (!title) {
    return res.status(400).json({ success: false, message: Strings.titleRequired });
  }
  // if (!description) {
  //   return res.status(400).json({ success: false, message: Strings.descRequired });
  // }
  
  let itemDatePurchase = (itemPurchaseDate?.length === 0 || !itemPurchaseDate) ? null : itemPurchaseDate;

  let sql = '';
  let queryParams = [];
  const thumbAssetNames = _.compact(assetNames.map(name => {
    const fileExt = _.last(_.split(name, "."));
    if (IMAGE_EXTENSIONS.includes(_.toLower(fileExt))) {
      return name.slice(0, name.lastIndexOf('.')) + "_thumb.jpg"
    }
    return null;
  }));
  if (invenId) {
    sql = 'UPDATE inventory SET photos=?, thumbnails=?, title=?, description=?, brand=?, itemCondition=?, sku=?, tags=?, ' + 
          'primaryColor=?, secondaryColor=?, listingPrice=?, originPrice=?, soldPrice=?, costPrice=?, currencyCode=?, internalNotes=?, ' +
          'upc=?, rnNumber=?, incompleteMarkets=?, status=?,  purchasePrice=?, itemHandlingCost=?, itemAdditionalCost=?, ' +
          'itemLocation=?, itemPurchaseDate=?  WHERE id=?';
    queryParams = [ _.join(assetNames, ','), _.join(thumbAssetNames, ','), title.replace(/‘|’/g, "'"), description, brand, condition, sku, tags, 
                  primaryColor, secondaryColor, listingPrice, originPrice, soldPrice, costPrice, currency, internalNotes, upc, rnNumber, incompleteMarkets, status, 
                  purchasePrice, itemHandlingCost, itemAdditionalCost, itemLocation, itemDatePurchase, invenId];
  } else {
    sql = 'INSERT INTO inventory (userId, photos, thumbnails, title, description, brand, itemCondition, sku, tags, ' +
          'primaryColor, secondaryColor, listingPrice, originPrice, costPrice, currencyCode, internalNotes, status, upc, ' +
          'rnNumber, incompleteMarkets, purchasePrice, itemHandlingCost, itemAdditionalCost, itemLocation, itemPurchaseDate) VALUES ' + 
          '(?, ?, ?, ?, ?, ?, ?, ?, ?, ' +
          '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    queryParams = [userId, _.join(assetNames, ','), _.join(thumbAssetNames, ','), title.replace(/‘|’/g, "'"), description, brand, condition, sku, tags,
                   primaryColor, secondaryColor, listingPrice, originPrice, costPrice, currency, internalNotes, status, upc, rnNumber, incompleteMarkets,
                   purchasePrice, itemHandlingCost, itemAdditionalCost, itemLocation, itemDatePurchase];
  }

  pool.query(sql, queryParams, (err, result) => {
    if (err) throw err;
    const listingId = invenId ?? result.insertId;
    return res.json({ success: true, data: { listingId } });
  });
}

exports.deleteInventory = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { inventoryId } = req.body;
    await utils.deleteInventory(inventoryId);
    return res.json({ success: true, data: { inventoryId } });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.downloadAssets = async(req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 's3Keys']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  let { s3Keys, inventoryId } = req.body;
  const invDir = 'public/assets/inventory/' + inventoryId;

  const downloadPromises = s3Keys.map(s3Key => {
    return new Promise(async (res, rej) => {
      let fileName = _.last(_.split(s3Key, '/'));
      const signedUrl = await utils.getS3SignedUrl(s3Key); 
      try {
        await utils.downloadFile(signedUrl, invDir, fileName)
        res(fileName);
      } catch (e) {
        rej(e);
      }
    })
  })

  const downloadResults = await Promise.allSettled(downloadPromises);
  let fileNames=[];
  downloadResults.forEach(dR => {
    if (dR.status === 'fulfilled') {
      fileNames.push(dR.value);
    }
  });
  return res.json({ success: true, data: fileNames});
}

exports.uploadAssetsToS3 = (req, res) => {
  const uploadDir = 'public/assets/inventory';
  const form = new multiparty.Form({ uploadDir });
  form.parse(req, async (err, fields, files) => {
    if (err) return res.status(400).json({ success: false, message: err.message });
    if (!files.file || files.file.length === 0) {
      return res.status(400).json({ success: false, message: Strings.filesRequired });
    }
    
    try {
      const inventoryId = fields.inventoryId?.[0];
      const generateThumb = fields.generateThumb?.[0];
      const assetNames = fields.assetNames;
      if (!inventoryId) {
        return res.status(400).json({ success: false, message: Strings.invalidDraftId });
      }
      await fs.ensureDir(uploadDir + "/" + inventoryId);
      const data = await BluebirdPromise.map(files.file, async (file, index) => {
        let moveToPath;
        if (!assetNames) { 
          moveToPath = "public/assets/inventory/" + inventoryId + "/" + file.originalFilename;
        } else {
          moveToPath = "public/assets/inventory/" + inventoryId + "/" + assetNames[index];
        }
        await fs.rename(file.path, moveToPath)
        const videoFile = file.headers['content-type']?.includes('video')
        let s3Key;
        if (!assetNames) { 
          s3Key = process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + inventoryId + '/' + file.originalFilename;
        } else {
          s3Key = process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + inventoryId + '/' + assetNames[index];
        }
        
        const uploadFn = process.env.STORAGE_SERVICE === STORAGE_SERVICES.all ? utils.uploadImageToS3_All : utils.uploadImageToS3;

        const [, thumbFileName] = await uploadFn(
          s3Key,
          moveToPath,
          !videoFile,
          generateThumb
        );

        const s3Keys = [{ key: s3Key }];
        const signedUrl = await utils.getS3SignedUrl(s3Key);

        const thumbKey = process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + inventoryId + '/' + thumbFileName
        let thumbUrl;
        if (thumbFileName) {
          s3Keys.push({ key: thumbKey })
          thumbUrl = await utils.getS3SignedUrl(thumbKey);
        } else {
          s3Keys.push({})
          thumbUrl = signedUrl;
        }
        
        s3Keys.push({ 
          key: signedUrl,       // for web version
          thumbKey: thumbUrl,   // for web version
          uri: signedUrl, 
          thumbUri: thumbUrl
        })
        return s3Keys
      });
      fs.rm(uploadDir + '/' + inventoryId, { recursive: true, force: true })
      return res.json({ success: true, data });
    } catch(e) {
      return res.status(400).json({ success: false, message: e.message });
    }
  })
}

exports.saveImportedListing_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['mode', 'userId', 'itemId', 'assets', 'primaryDetails', 'secondaryDetails', 'importFrom', 'data']);
  if (!validateResp.success) {
    if (!req.body.mode) {
      return res.status(400).json({ success: false, message: Strings.upgradeRequired });
    }
    return res.status(400).json(validateResp);
  }
  try {
    const resp = await this.saveImportedListing(req.body);
    return res.json({ success: true, data: resp });   
  } catch(e) {
    console.log("saveImportedListing_api err: ", e);
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.saveImportedListing = async (savingData) => {
  const { mode, userId, assets, primaryDetails, secondaryDetails, importFrom, data, slug, itemId } = savingData;
  let { title, description, brand, condition, primaryColor, secondaryColor, listingPrice, originPrice, currency} = primaryDetails;
  const { costPrice, sku, upc, rnNumber, tags, internalNotes } = secondaryDetails;
  // Check required fields
  if (!title) {
    throw new Error(Strings.titleRequired);
  }
  if (!description) {
    throw new Error(Strings.descRequired);
  }
  if (Array.isArray(brand)) { 
    // Some items in ebay has multiple brands
    // E.g, https://www.ebay.com/itm/285687593024
    brand = _.join(brand, ', ');
  }
  const status = (mode === 'draft') ? LISTING_STATUS.draft : LISTING_STATUS.active;
  const incompleteMarkets = (mode === 'draft') ? [importFrom] : [];
  const listedMarkets = (mode === 'active') ? [importFrom] : [];

  let sql = 'INSERT INTO inventory (userId, title, description, brand, itemCondition, sku, tags, ' +
            'primaryColor, secondaryColor, listingPrice, originPrice, costPrice, currencyCode, internalNotes, status, importFrom, ' + 
            'upc, rnNumber, incompleteMarkets, listedMarkets) VALUES ' + 
            '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
  let queryParams = [userId, title, description, brand, condition, sku, tags,
                primaryColor, secondaryColor, listingPrice, originPrice, costPrice, currency ?? 'USD', internalNotes, status, importFrom,
                upc, rnNumber, JSON.stringify(incompleteMarkets), JSON.stringify(listedMarkets)];
  let downloadDir;
  try {  
    const [result] = await promisePool.query(sql, queryParams);
    const listingId = result.insertId;
    downloadDir = 'public/assets/inventory/' + listingId;
    if (!(await fs.exists(downloadDir))) {
      await fs.mkdir(downloadDir);
    }
    const [marketName, area] = importFrom.split("_");
    const picDownPromises = _.map(assets, ass => {
      return new Promise(async (res, rej) => {
        let fileName;
        let fileUrl;
        if (ass.type.includes('video')) {
          // const extension = path.extname(ass.uri);
          fileName = utils.makeId(8) + ".mp4";
          fileUrl = ass.uri;
        } else {
          fileName = utils.makeId(8) + '.jpg';
          fileUrl = ass.uri_large;
        }
        try {
          if (importFrom.includes(MARKETS.grailed)) {
            let retryCount = 0;
            while (true) {
              const proxy = await utils.getRandomSmartProxy(area);
              try {
                await utils.downloadFile(fileUrl, downloadDir, fileName, proxy);
                break;
              } catch (e) {
                if (retryCount > 10) {
                  throw e;
                }
                retryCount ++;
                if (e.response?.status === 403) {
                  continue;
                }
                break;
              }
            }
          } else if (importFrom.includes(MARKETS.poshmark)) {
            let retryCount = 0;
            while (true) {
              try {
                await utils.downloadFile(fileUrl, downloadDir, fileName);
                break;
              } catch (e) {
                // Some jpg files in poshmark throw Access denied error
                // Download webp instead
                fileUrl = fileUrl.replace('l_', 'l_wp_').replace('.jpg', '.webp');
                if (retryCount > 1) {
                  throw e;
                }
                retryCount ++;
                continue;
              }
            }
          } else {
            if (_.endsWith(fileUrl, ".m3u8")) {
              await new Promise((res, rej) => {
                const destMp4Path = downloadDir + "/" + fileName;
                ffmpeg(fileUrl).toFormat("mp4").keepDAR().saveToFile(destMp4Path).on("end", () => {
                  res();
                }).on("error", (e) => {
                  rej(e);
                })
              })
              
            } else {
              await utils.downloadFile(fileUrl, downloadDir, fileName);
            }
          }
          
          // Upload file to S3 storage
          const destPath = downloadDir + '/' + fileName;
          const isVideoFile = ass.type.includes('video');
          res(await utils.uploadImageToS3_All(process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + listingId + '/' + fileName, destPath, !isVideoFile, !isVideoFile))
        } catch (e) {
          rej(e);
        }
      })
    });

    const fileNames = [];
    const results = await Promise.allSettled(picDownPromises);
    results.forEach(result => {
      if (result.status === 'fulfilled') {
        fileNames.push(result.value);
      }
    })
    const unzippedFileNames = _.unzip(fileNames);
    const photos = _.uniq(_.compact(unzippedFileNames[0]));
    const thumbnails = _.uniq(_.compact(unzippedFileNames[1]));
    sql = 'UPDATE inventory SET photos=?, thumbnails=? WHERE id=?';
    await promisePool.query(sql, [_.join(photos, ','), _.join(thumbnails, ','), listingId]);
    await this.saveMarketInventory(userId, listingId, data, itemId, area, marketName, slug, mode);
    let thumb_existence = false;
    if (thumbnails?.[0]) {
      thumb_existence = await utils.checkFileExistence(process.env.SERVER_ID + '/prod/inventory/' + listingId + '/' + thumbnails?.[0]);
    }
    const thumbnailUrl = thumb_existence ? await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + listingId + '/' + thumbnails?.[0]) : await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + listingId + '/' + photos[0]);
    const ret = { 
      listingId, 
      fileNames,
      id: listingId,
      userId,
      photos,
      thumbnails,
      thumbnailUrl,
      title,
      description,
      brand,
      itemCondition: condition,
      sku,
      tags: _.split(tags, ','),
      primaryColor,
      secondaryColor,
      listingPrice,
      originPrice,
      costPrice,
      currencyCode: currency,
      internalNotes: internalNotes,
      status,
      importFrom,
      upc,
      rnNumber,
      incompleteMarkets: JSON.stringify(incompleteMarkets),
      listedMarkets: JSON.stringify(listedMarkets)
    }
    return ret;
  } catch(e) {
    console.log(e, { method: 'saveImportedListing' });
    throw new Error(e.message);
  } finally {
    fs.rm(downloadDir, { recursive: true, force: true });
  }
}

exports.tagActiveListing = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'market', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { userId, inventoryId, market, data, listedId, slug, area } = req.body;
    
    let { listedMarkets, incompleteMarkets  } = await new Promise((resolve) => {
      const sql = 'SELECT * FROM inventory WHERE id=?'
      pool.query(sql, [inventoryId], (err, results) => {
        if (err) throw err;
        resolve(results[0]);
      });
    });
  
    let queryArr = [];
    let queryParams = [];
    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
    
    switch(market){
      case MARKETS.poshmark:
        arrListedMarkets.push(`${market}_${area}`);
        arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
        arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
        await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS.poshmark);
        break;
      case MARKETS.mercari:
        arrListedMarkets.push(`${market}_${area}`);
        arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
        arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
        await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS.mercari);
        break;
      case MARKETS.depop:
        arrListedMarkets.push(`${market}_${area}`);
        arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
        arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
        await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS.depop, slug);
        break;
      case MARKETS.ebay:
        arrListedMarkets.push(`${market}_${area}`);
        arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
        arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
        await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS.ebay);
        break;
      // case MARKETS_NOT_SUPPORT.kidizen:
      //   arrListedMarkets.push(`${market}_${area}`);
      //   arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
      //   arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
      //   await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS_NOT_SUPPORT.kidizen);
      //   break;
      case MARKETS.grailed:
        arrListedMarkets.push(`${market}_${area}`);
        arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
        arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
        await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS.grailed);
        break;
      // case MARKETS_NOT_SUPPORT.vinted:
      //   arrListedMarkets.push(`${market}_${area}`);
      //   arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
      //   arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
      //   await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS_NOT_SUPPORT.vinted);
      //   break;
      case MARKETS.etsy:
        arrListedMarkets.push(`${market}_${area}`);
        arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
        arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
        await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS.etsy);
        break;
      // case MARKETS_NOT_SUPPORT.shopify:
      //   arrListedMarkets.push(`${market}_${area}`);
      //   arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
      //   arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
      //   await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS_NOT_SUPPORT.shopify, slug);
      //   break;
      case MARKETS.whatnot:
        arrListedMarkets.push(`${market}_${area}`);
        arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
        arrIncompleteMarkets = arrIncompleteMarkets.filter(m=> m !== `${market}_${area}`);
        await this.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, MARKETS.whatnot);
        break;
    };
  
    queryArr.push('UPDATE inventory SET listedMarkets=?, incompleteMarkets=?, actionRequired=0 WHERE id=?');
    queryParams = [...queryParams, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];
    pool.query(_.join(queryArr, ';'), queryParams, (err) => {
      if (err) throw err;
      return res.json({ success: true, data: {arrListedMarkets}});
    });
  } catch(e) {
    console.error(e, { method: 'tagActiveListing' });
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.removeActiveTag = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'market', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { userId, inventoryId, market, area } = req.body;
    
    let { listedMarkets } = await new Promise((resolve) => {
      const sql = 'SELECT * FROM inventory WHERE id=?'
      pool.query(sql, [inventoryId], (err, results) => {
        if (err) throw err;
        resolve(results[0]);
      });
    });
  
    let queryArr = [];
    let queryParams = [];
    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    // if( arrListedMarkets.length <= 1){
    //   return res.status(400).json({ success: false, message: Strings.tagRemoveNotAllowed });
    // }

    arrListedMarkets = arrListedMarkets.filter(m=> m !== `${market}_${area}`);  
    arrListedMarkets = _.uniq(_.compact(arrListedMarkets));
    const lowerMarketName = market.toLowerCase()
    const isDepop = lowerMarketName === "depop"
    const isShopify = lowerMarketName === "shopify"
    if (!isDepop && !isShopify) {
      queryArr.push(`UPDATE ${lowerMarketName}_inventory SET listedId=?, existing=0 WHERE inventoryId=? AND area=?`);
      queryParams= [...queryParams, null, inventoryId, area ] ;
    } else {
      queryArr.push(`UPDATE ${lowerMarketName}_inventory SET listedId=?, ${lowerMarketName}Slug=?, existing=0 WHERE inventoryId=? AND area=?`);
      queryParams = [...queryParams, null, null, inventoryId, area];
    }
  
    queryArr.push('UPDATE inventory SET listedMarkets=? WHERE id=?');
    queryParams = [...queryParams, JSON.stringify(arrListedMarkets), inventoryId];
    pool.query(_.join(queryArr, ';'), queryParams, (err) => {
      if (err) throw err;
      return res.json({ success: true, data: {arrListedMarkets}});
    });
  } catch(e) {
    console.log(e, { method: 'removeActiveTag' });
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getInventories = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'status', 'offset', 'limit']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, status, offset, limit, sortBy, searchStr, marketPlace, showActionRequired, filterModeListedOn, primaryColor } = req.query;
  let queryArr = [];
  let queryParams = [];
  let searchTerms = [];
  let sortField, sortVal;
  
  let validColors = [];
  if (primaryColor) {
    const colors = Array.isArray(primaryColor) ? primaryColor : [primaryColor];
    validColors = colors.filter(color => color && color.trim()).map(color => color.trim());
  }
  
  // Parse sortBy parameter: format is "{column}_{direction}" (e.g., "createdAt_DESC", "listingPrice_ASC", "title_ASC")
  if (sortBy && typeof sortBy === 'string' && sortBy.indexOf('_') !== -1) {
    const parts = _.split(sortBy, '_');
    sortField = parts[0];
    sortVal = parts[1] || 'DESC'; // Default to DESC if direction not provided
  } else {
    // Fallback to default sorting if sortBy is not in expected format
    sortField = "date";
    sortVal = (sortBy && typeof sortBy === 'string') ? sortBy : 'DESC';
  }

  // Normalize sort direction to uppercase and validate
  sortVal = (sortVal || 'DESC').toUpperCase().trim();
  if (sortVal !== 'ASC' && sortVal !== 'DESC') {
    sortVal = 'DESC'; // Default to DESC if invalid direction
  }

  // Map sortField to actual database column names
  // Handle legacy "date" and "price" values for backward compatibility
  if (sortField === "date") {
    sortField = status !== LISTING_STATUS.sold ? 'createdAt' : 'soldDate';
  } else if (sortField === "price") {
    // For sold items, use soldPrice; for others, use listingPrice
    if (status === LISTING_STATUS.sold) {
      // For sold items, sort by soldPrice, fallback to listingPrice if soldPrice is NULL or empty
      sortField = "CAST(COALESCE(NULLIF(soldPrice, ''), NULLIF(listingPrice, ''), 0) AS DECIMAL(10,2))";
    } else {
      sortField = "CONVERT(COALESCE(listingPrice, 0), FLOAT)";
    }
  } else if (sortField === "listingPrice") {
    // Handle direct listingPrice column name
    // For sold items, use soldPrice first, then fallback to listingPrice if soldPrice is NULL/empty
    if (status === LISTING_STATUS.sold) {
      // For sold items, sort by soldPrice, fallback to listingPrice if soldPrice is NULL or empty
      // Handle NULL values: for ASC (low to high), NULLs should come first (treated as 0)
      // For DESC (high to low), NULLs should come last
      sortField = "CAST(COALESCE(NULLIF(soldPrice, ''), NULLIF(listingPrice, ''), 0) AS DECIMAL(10,2))";
    } else {
      sortField = "CONVERT(COALESCE(listingPrice, 0), FLOAT)";
    }
  } else if (sortField === "createdAt") {
    // Direct column name - for sold items, use soldDate instead of createdAt
    // For sold items, users typically want to see when items were sold, not when they were created
    if (status === LISTING_STATUS.sold) {
      sortField = "soldDate";
    } else {
      sortField = "createdAt";
    }
  } else if (sortField === "soldDate") {
    // Direct column name - use as is
    // MySQL handles NULL dates correctly in sorting (NULLs come first in ASC, last in DESC)
    sortField = "soldDate";
  } else if (sortField === "title") {
    // Direct column name - use as is for both active and sold items
    // Handle NULL and empty strings consistently
    sortField = "COALESCE(NULLIF(title, ''), '')";
  } else if (sortField === "soldPrice") {
    // Handle soldPrice directly with proper type conversion
    // No fallback to listingPrice - use soldPrice only
    sortField = "CAST(COALESCE(NULLIF(soldPrice, ''), 0) AS DECIMAL(10,2))";
  } else {
    // For any other field, try to use it directly (with validation)
    // Common inventory fields that can be sorted
    const allowedSortFields = ['title', 'createdAt', 'soldDate', 'listingPrice', 'soldPrice', 'brand', 'itemCondition', 'primaryColor'];
    if (allowedSortFields.includes(sortField)) {
      // Use the field as is
      if (sortField === 'listingPrice') {
        // For listingPrice, check if it's sold status to use soldPrice
        if (status === LISTING_STATUS.sold) {
          // For sold items, use soldPrice, fallback to listingPrice if soldPrice is NULL or empty
          sortField = `CAST(COALESCE(NULLIF(soldPrice, ''), NULLIF(listingPrice, ''), 0) AS DECIMAL(10,2))`;
        } else {
          sortField = `CONVERT(COALESCE(listingPrice, 0), FLOAT)`;
        }
      } else if (sortField === 'soldPrice') {
        // Use soldPrice only, no fallback to listingPrice
        sortField = `CAST(COALESCE(NULLIF(soldPrice, ''), 0) AS DECIMAL(10,2))`;
      } else if (sortField === 'title') {
        sortField = `COALESCE(NULLIF(title, ''), '')`;
      } else if (sortField === 'createdAt') {
        // For createdAt, check if it's sold status to use soldDate
        if (status === LISTING_STATUS.sold) {
          sortField = `soldDate`;
        } else {
          sortField = `createdAt`;
        }
      }
      // soldDate is handled above, no need for COALESCE
    } else {
      // Default to createdAt if field is not recognized
      sortField = status !== LISTING_STATUS.sold ? 'createdAt' : 'soldDate';
    }
  }
  
  let marketplaceQuery = [];   
  let draftStatusQuery = [];
  let activeStatusQuery = [];
  let soldStatusQuery = [];
  let bModeListedOn = !(filterModeListedOn=='false');
  if (marketPlace?.length > 0) {
    if(bModeListedOn){
      draftStatusQuery = marketPlace.map((m) => `importFrom LIKE "%${m.toLowerCase()}%"`); 
      activeStatusQuery = marketPlace.map((m) => `listedMarkets LIKE "%${m.toLowerCase()}%"`);
      soldStatusQuery = marketPlace.map((m) => `soldPlatform LIKE "%${m.toLowerCase()}%"`);
    } else {
      draftStatusQuery = marketPlace.map((m) => `importFrom NOT LIKE "%${m.toLowerCase()}%"`); 
      activeStatusQuery = marketPlace.map((m) => `listedMarkets NOT LIKE "%${m.toLowerCase()}%"`);
      soldStatusQuery = marketPlace.map((m) => `soldPlatform NOT LIKE "%${m.toLowerCase()}%"`);
    }
    if (status === LISTING_STATUS.draft) {       
        marketplaceQuery = draftStatusQuery;
    } else if (status === LISTING_STATUS.active) {
        marketplaceQuery = activeStatusQuery;
    } else if (status === LISTING_STATUS.sold) {        
        marketplaceQuery = soldStatusQuery;
    }
  }

  var where = "userId=" + userId + " AND status LIKE ?", whereActionRequired = "TRUE", whereCurrent = "TRUE", whereDraft = "TRUE", whereActive = "TRUE", whereSold = "TRUE";
  if (searchStr) {
    searchStr = searchStr.replace(/‘|’/g, "'").replace(/'/g, "\\'");
    searchTerms = _.chain(searchStr)
      .split(/\s+/)
      .map(term => _.trim(term))
      .filter(Boolean)
      .uniq()
      .value();
    if (searchTerms.length > 0) {
      const searchConditions = searchTerms
        .map(() => '(title LIKE ? OR sku LIKE ?)')
        .join(' AND ');
      where += ` AND (${searchConditions})`;
    }
  }
  if (validColors.length > 0) {
    const colorConditionsPrimary = validColors.map(() => 'primaryColor LIKE ?').join(' OR ');
    const colorConditionsSecondary = validColors.map(() => 'secondaryColor LIKE ?').join(' OR ');
    where += ` AND (${colorConditionsPrimary} OR ${colorConditionsSecondary})`;
  }
  if (showActionRequired == "true" && status === LISTING_STATUS.active) {
    whereActionRequired = " actionRequired=1"
  }
  if (marketPlace?.length > 0) {
    if(bModeListedOn){
      whereCurrent = marketplaceQuery.join(' OR ');
      whereDraft = draftStatusQuery.join(' OR ');
      whereActive = activeStatusQuery.join(' OR ');
      whereSold = soldStatusQuery.join(' OR ');
    } else {
      whereCurrent = marketplaceQuery.join(' AND ');
      whereDraft = draftStatusQuery.join(' AND ');
      whereActive = activeStatusQuery.join(' AND ');
      whereSold = soldStatusQuery.join(' AND ');
    }
  }

  queryArr.push(`SELECT id, 
        title, 
        description, 
        brand, 
        itemCondition, 
        primaryColor, 
        secondaryColor, 
        listingPrice, 
        originPrice, 
        costPrice, 
        currencyCode, 
        sku, 
        upc, 
        rnNumber, 
        tags, 
        internalNotes,
        createdAt, 
        soldDate, 
        listedMarkets, 
        importFrom, 
        soldPlatform, 
        photos, 
        thumbnails, 
        incompleteMarkets, 
        soldPrice, 
        delistFailedMarkets, 
        delistScheduledMarkets 
      FROM inventory WHERE ${where} AND (${whereCurrent}) AND (${whereActionRequired}) ORDER BY ${sortField} ${sortVal}, id ${sortVal} LIMIT ${limit} OFFSET ${offset}`);
  queryParams.push(`%${status}%`);
  if (searchTerms.length > 0) {
    searchTerms.forEach(term => {
      queryParams.push(`%${term}%`);
      queryParams.push(`%${term}%`);
    });
  }
  if (validColors.length > 0) {
    validColors.forEach(color => queryParams.push(`%${color}%`));
    validColors.forEach(color => queryParams.push(`%${color}%`));
  }
  queryArr.push(`SELECT COUNT(*) AS draftCount FROM inventory WHERE ${where} AND (${whereDraft})`);
  queryParams.push(`%${LISTING_STATUS.draft}%`);
  if (searchTerms.length > 0) {
    searchTerms.forEach(term => {
      queryParams.push(`%${term}%`);
      queryParams.push(`%${term}%`);
    });
  }
  if (validColors.length > 0) {
    validColors.forEach(color => queryParams.push(`%${color}%`));
    validColors.forEach(color => queryParams.push(`%${color}%`));
  }
  queryArr.push(`SELECT COUNT(*) AS activeCount FROM inventory WHERE ${where} AND (${whereActive}) AND (${whereActionRequired})`);
  queryParams.push(`%${LISTING_STATUS.active}%`);
  if (searchTerms.length > 0) {
    searchTerms.forEach(term => {
      queryParams.push(`%${term}%`);
      queryParams.push(`%${term}%`);
    });
  }
  if (validColors.length > 0) {
    validColors.forEach(color => queryParams.push(`%${color}%`));
    validColors.forEach(color => queryParams.push(`%${color}%`));
  }
  queryArr.push(`SELECT COUNT(*) AS soldCount FROM inventory WHERE ${where} AND (${whereSold})`);
  queryParams.push(`%${LISTING_STATUS.sold}%`);
  if (searchTerms.length > 0) {
    searchTerms.forEach(term => {
      queryParams.push(`%${term}%`);
      queryParams.push(`%${term}%`);
    });
  }
  if (validColors.length > 0) {
    validColors.forEach(color => queryParams.push(`%${color}%`));
    validColors.forEach(color => queryParams.push(`%${color}%`));
  }

  pool.query(_.join(queryArr, ';'), queryParams, async (err, results) => {
    if (err) throw err;
    let data = results[0];
    const newData = [];
    for (const item of data) {
      const { tags } = item;
      const photos = _.uniq(_.compact(_.split(item.photos, ',')));
      const thumbnails = _.uniq(_.compact(_.split(item.thumbnails, ',')));
      let thumb_existence = false;
      if (thumbnails?.[0]) {
        thumb_existence = await utils.checkFileExistence(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + thumbnails?.[0]);
      }
      const thumbnailUrl = thumb_existence ? await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + thumbnails?.[0]) : await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + photos[0]);
      let arrListedMarkets = item.listedMarkets ? JSON.parse(item.listedMarkets) : [];
      arrListedMarkets = arrListedMarkets.filter(m => !m.includes('Kidizen') && !m.includes('Vinted') && !m.includes('Shopify'));
      const listedMarkets = JSON.stringify(arrListedMarkets);
      newData.push({ ...item, listedMarkets, photos, thumbnails, tags: _.split(tags, ','), thumbnailUrl});
    }
    
    const draftCount = results[1][0]['draftCount'];
    const activeCount = results[2][0]['activeCount'];
    const soldCount = results[3][0]['soldCount'];
    return res.json({ success: true, data: newData, offset: parseInt(offset), limit: parseInt(limit), draftCount, activeCount, soldCount });
  })
}

const fetchInvalidInventories = async (userId, withRecommend, onProgress = null) => {
  const reportProgress = (progress, stage) => {
    if (typeof onProgress !== 'function') return;
    const normalized = Math.max(0, Math.min(100, Math.round(progress)));
    onProgress(normalized, stage);
  };

  reportProgress(1, 'loading_invalid_links');
  let sql = '';
  
  const titleSimilarityThreshold = 50;
  const descriptionSimilarityThreshold = 85;

  const normalizeText = (text) => _.toLower(_.trim(text || '')).replace(/\s+/g, ' ');

  const similarityPct = (a, b) => {
    const s1 = normalizeText(a);
    const s2 = normalizeText(b);
    if (!s1 || !s2) return 0;
    const maxLen = Math.max(s1.length, s2.length);
    if (!maxLen) return 0;
    return Math.round(((maxLen - distance(s1, s2)) / maxLen) * 10000) / 100;
  };

  const normalizeCategorySegments = (category) => {
    const normalized = normalizeText(category).replace(/\s*>\s*/g, '>');
    if (!normalized) return [];
    return normalized.split('>').map(seg => _.trim(seg)).filter(Boolean);
  };

  const hasCategoryMatch = (sourceCategory, candidateCategory) => {
    const sourceSegments = normalizeCategorySegments(sourceCategory);
    if (!sourceSegments.length || !candidateCategory) return true;
    const normalizedCandidate = normalizeText(candidateCategory);
    return sourceSegments.some(source =>
      source === normalizedCandidate
    );
  };

  const pickBestCandidate = (sourceTitle, sourceDescription, sourceCategory, candidates) => {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const scored = candidates.map(candidate => {
      const titleSimilarity = (candidate.title) ? similarityPct(sourceTitle, candidate.title) : 0;
      const categoryMatched = (candidate.category) ? hasCategoryMatch(sourceCategory, candidate.category) : true;
      const descriptionSimilarity = similarityPct(sourceDescription, candidate.description);
      const textPassed = titleSimilarity >= titleSimilarityThreshold || descriptionSimilarity >= descriptionSimilarityThreshold;
      const score = Math.max(titleSimilarity, descriptionSimilarity);
      return { candidate, textPassed, categoryMatched, score };
    });

    const valid = scored
      .filter(item => item.textPassed && item.categoryMatched)
      .sort((a, b) => b.score - a.score);
    return valid[0]?.candidate || null;
  };

  const getBrokenInfoPromises = Object.keys(MARKETS).map(platform => {
    return new Promise((res) => {
      sql = `SELECT inventoryId, i.title, i.description, pi.categoryName, area FROM ${platform}_inventory pi LEFT JOIN inventory i ON pi.inventoryId=i.id WHERE pi.userId='${userId}' AND existing=0 AND listedId IS NOT NULL AND listedId!='' AND i.status='active';`
      pool.query(sql, (err, results) => {
        if (err) throw err;
        if (results.length === 0) return res([]);
        let retArr = [];
        _.forEach(results, item => {
          const { inventoryId, title, description, categoryName, area } = item;
          retArr.push({ inventoryId, title, description, category: categoryName, market: `${MARKETS[platform]}_${area}` });
        })
        return res(retArr);
      })
    })
  })
  const getResults = await Promise.allSettled(getBrokenInfoPromises);
  reportProgress(20, 'loading_missing_links');

  const market_places = [
    { name: MARKETS.poshmark, countries: ['us', 'ca'] },
    { name: MARKETS.ebay, countries: ['us', 'ca', 'gb'] },
    { name: MARKETS.mercari, countries: ['us'] },
    { name: MARKETS.depop, countries: ['us', 'ca', 'gb'] },
    { name: MARKETS.whatnot, countries: ['us', 'ca', 'gb'] },
    { name: MARKETS.grailed, countries: ['us', 'ca', 'gb'] },
    { name: MARKETS.etsy, countries: ['us', 'ca', 'gb'] },
  ]
  const getMissingInfoPromises = Object.keys(MARKETS).map(async platform => {
    const areas = market_places.find(market => _.toLower(market.name) === platform)?.countries;
    let retArr = [];
    for (const area of areas) {
      const sqlQuery = `SELECT i.id as inventoryId, i.title, i.description FROM inventory i LEFT JOIN ${platform}_inventory pi ON pi.inventoryId=i.id WHERE i.userId='${userId}' AND i.listedMarkets LIKE "%${platform}_${area}%" AND i.status='active' AND i.createdAt>"2025-01-01" AND pi.inventoryId IS NULL;`
      const [results] = await promisePool.query(sqlQuery);
      if (results.length === 0) continue;

      for (const item of results) {
        const { inventoryId, title, description } = item;
        retArr.push({ inventoryId, title, description, category: null, market: `${MARKETS[platform]}_${area}` });
      }
    }
      
    return retArr;
  })

  const getResults2 = await Promise.allSettled(getMissingInfoPromises);
  reportProgress(30, 'grouping_results');

  let arrResults = [];
  getResults.forEach(result => {
    if (result.status === 'fulfilled') {
      if (result.value.length > 0) {
        arrResults.push(...result.value);
      }
    }
  });
  getResults2.forEach(result => {
    if (result.status === 'fulfilled') {
      if (result.value.length > 0) {
        arrResults.push(...result.value);
      }
    }
  });

  const ret = arrResults.reduce((acc, curr) => {
    let index = acc.findIndex(iter => iter.inventoryId === curr.inventoryId)
    if (index === -1) {
      acc.push({ inventoryId: curr.inventoryId, title: curr.title, description: curr.description, categories: [], markets: [] });
      index = acc.length - 1;
    }
    acc[index].categories.push(curr.category);
    acc[index].markets.push(curr.market);
    return acc;
  }, []);

  const marketUserIds = {};
  const shouldRecommend = (withRecommend === true || withRecommend === 'true');
  if (shouldRecommend) {
    const hasDepopInvalidLinks = ret.some(item => (item.markets || []).some(market => market?.startsWith(`${MARKETS.depop}_`)));
    const depopClosetsByUserId = {};
    const depopClosetFetchPromises = {};
    const getDepopClosetItems = async (marketUserId) => {
      if (!hasDepopInvalidLinks) {
        return [];
      }
      if (depopClosetsByUserId[marketUserId] !== undefined) {
        return depopClosetsByUserId[marketUserId];
      }
      if (!depopClosetFetchPromises[marketUserId]) {
        depopClosetFetchPromises[marketUserId] = depopAPIs.getAllDepopClosets(marketUserId)
          .then((items) => {
            depopClosetsByUserId[marketUserId] = items || [];
            return depopClosetsByUserId[marketUserId];
          })
          .catch(() => {
            depopClosetsByUserId[marketUserId] = [];
            return depopClosetsByUserId[marketUserId];
          });
      }
      return depopClosetFetchPromises[marketUserId];
    };

    let processedItems = 0;
    const totalItems = ret.length || 1;
    await BluebirdPromise.map(ret, async (brokenItem) => {
      const { title, description, categories, markets } = brokenItem;
      const recommends = {};
      await BluebirdPromise.map(markets, async (market, index) => {
        try {
          const [platform, area] = market.split('_');
          const platformKey = _.toLower(platform);
          const cacheKey = `${platformKey}_${area}`;
          const category = categories?.[index] || null;

          let marketUserId = marketUserIds[cacheKey];
          if (marketUserId === undefined) {
            let sql = '';
            if (platform == MARKETS.mercari) {
              sql = `SELECT * FROM ${platformKey}_accounts WHERE userId=${userId}`;
            } else if (platform == MARKETS.poshmark) {
              sql = `SELECT * FROM ${platformKey}_accounts WHERE userId=${userId} AND area="${area}"`;
            } else {
              sql = `SELECT * FROM ${platformKey}_accounts WHERE userId=${userId} AND country="${area}"`;
            }
            const [accRows] = await promisePool.query(sql);
            if (!accRows || accRows.length === 0) {
              marketUserIds[cacheKey] = null;
              recommends[market] = null;
              return;
            }
            const accountRow = accRows[0];
            const userIdField = getMarketUserIdField(platformKey);
            marketUserIds[cacheKey] = accountRow ? accountRow[userIdField] : null;
            marketUserId = marketUserIds[cacheKey];
          }

          if (!marketUserId) {
            marketUserIds[cacheKey] = null;
            recommends[market] = null;
            return;
          }

          // call market-specific search helpers where available
          let candidates = [];
          if (platform === MARKETS.poshmark) {
            const { data } = await poshmarkAPIs.getPoshmarkClosets(marketUserId, 'best_match', null, title, 5);
            candidates = data?.map(item => {
              return {
                id: item.id,
                title: item.title,
                description: item.description,
                category: item.catalog?.category_obj?.display,
                imageURL: _.replace(item.picture_url, "m_", "s_"),
                price: item.price_amount?.val,
                currency: item.price_amount?.currency_code
              }
            }) || [];
          } else if (platform === MARKETS.ebay) {
            const searchList = await ebayAPIs.getEbaySearchList(marketUserId, title, 0, 5, 'relevance', true);
             
            let items = searchList?.itemSummaries;
            if (items?.length > 0) {
              items = items.map(item => {
                // item.categories.sort((a, b) => Number(a.categoryId) - Number(b.categoryId));
                if (item.image?.imageUrl) {
                  return {
                    id: item.legacyItemId,
                    title: item.title,
                    description: item.description,
                    category: item.categories?.[0]?.categoryName,
                    imageURL: typeof (item.image.imageUrl) === 'string' ? item.image.imageUrl : item.image.imageUrl[0],
                    price: item.price?.value,
                    currency: item.price?.currency
                  }
                } else {
                  return null;
                }
              });
              items = _.compact(items);
            }
            candidates = items || [];
          } else if (platform === MARKETS.mercari) {
            const resp = await mercariAPIs.getMercariItemsInCloset(marketUserId, 1, "created", "asc", title);
            const { items } = resp;
            candidates = items?.map(item => {
              return {
                id: item.id,
                title: item.name,
                description: item.description,
                imageURL: item.photos[0]?.thumbnail,
                price: (item.price / 100).toFixed(2),
                currency: "USD",
              }
            }) || [];
          } else if (platform === MARKETS.depop) {
            const resp = await getDepopClosetItems(marketUserId);
            // check first 100 chars of description for matching as depop 
            const query = description?.slice(0, 100);
            const lowerQuery = query.toLowerCase();
            const items = resp?.filter((item) => {
              return item.description?.toLowerCase().includes(lowerQuery);
            })
            candidates = items?.map(item => {
              const picFormats = Object.values(item.pictures_data[0].formats);
              const widthArr = picFormats.map(p => p.width);
              const minWidth = Math.min(...widthArr);
              const minWidthPic = picFormats.find(p => p.width === minWidth).url;
              return {
                id: item.id,
                slug: item.slug,
                // title: _.truncate(item.description.split(/[.!?]/)[0].trim(), { length: 100, omission:"" }),
                description: item.description,
                imageURL: minWidthPic,
                price: item.price_amount,
                currency: item.price_currency,
              }
            }) || [];
          } else if (platform === MARKETS.whatnot) {
            const data = await whatnotAPIs.getWhatnotItems(marketUserId, null, title, uuidv4(), `${uuidv4()}_shop`);
            if (data?.edges?.length > 0) {
              const results = await Promise.allSettled(
                data.edges.map(({ node }) => new Promise(async (res) => {
                  try {
                    const itemDetails = await whatnotAPIs.getWhatnotItemDetails(marketUserId, node.id, uuidv4(), uuidv4());
                    itemDetails.imageUrl = itemDetails.images[0].url;
                    return res(itemDetails);
                  } catch (e) {
                    return res(null);
                  }
                }))
              )
              data.edges = _.compact(results.map(result => result.value));
            }
            candidates = data?.edges?.map(item => {
              return {
                id: item.id,
                title: item.title,
                description: item.description,
                imageURL: item.imageUrl,
                price: ((item.price?.amount ?? 0) / 100).toFixed(2),
                currency: item.price?.currency ?? 'USD',
              }
            }) || [];
          } else if (platform === MARKETS.grailed) {
            const resp = await grailedAPIs.getAllGrailedClosets(marketUserId)
            const lowerQuery = title?.toLowerCase();
            const items = resp?.filter((item) => {
              return item.title?.toLowerCase().includes(lowerQuery);
            })
            candidates = items?.map(item => {
              return {
                id: item.id,
                title: item.title,
                description: item.description,
                imageURL: item.imageUrl,
                price: item.price,
                currency: item.currency,
              }
            }) || [];
          } else if (platform === MARKETS.etsy) {
            const resp = await etsyAPIs.getEtsyClosets(marketUserId, title, null, null);
            const { items } = resp;
            candidates = items?.map(item => {
              return {
                id: item.id,
                title: item.title,
                description: item.description,
                imageURL: item.imageUrl,
                price: item.price,
                currency: item.currency,
              }
            });
          }

          // console.log("======candidates:", { userId, title, market, candidates });
          if (!candidates || candidates.length === 0) {
            recommends[market] = [];
            return;
          }

          // choose the best candidate only if text similarity passes threshold and category is compatible.
          const matched = pickBestCandidate(title, description, category, candidates);
          recommends[market] = matched ? [matched] : [];
        } catch (e) {
          recommends[market] = [];
        }
      }, { concurrency: 5 });

      brokenItem.recommended = recommends;
      processedItems += 1;
      const recommendProgress = 30 + Math.round((processedItems / totalItems) * 60);
      reportProgress(recommendProgress, 'building_recommendations');
    }, { concurrency: 3 });
  } else {
    reportProgress(90, 'skipping_recommendations');
  }
  
  const invalidInvenIds = ret.map(item => item.inventoryId);
  if (invalidInvenIds.length > 0) {
    const invalidIdsString = invalidInvenIds.join(',');
    const query = `UPDATE inventory SET actionRequired = (CASE WHEN id IN (${invalidIdsString}) THEN 1 ELSE 0 END) WHERE userId='${userId}'`;
    await promisePool.query(query);
  }

  reportProgress(100, 'completed');
  return ret;
};

exports.getInvalidInventories = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { userId, withRecommend } = req.query;
  try {
    const ret = await fetchInvalidInventories(userId, withRecommend);
    return res.json({ success: true, data: ret });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.startGetInvalidInventoriesJob = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { userId, withRecommend } = req.body;
  const activeJob = [...invalidInventoriesJobs.values()].find(job =>
    String(job.userId) === String(userId) && (job.status === 'pending' || job.status === 'running')
  );

  if (activeJob) {
    return res.status(200).json({
      success: true,
      data: {
        jobId: activeJob.jobId,
        status: activeJob.status,
        progress: activeJob.progress,
        progressStage: activeJob.progressStage,
      }
    });
  }

  const jobId = uuidv4();
  const job = {
    jobId,
    userId,
    withRecommend: withRecommend === true || withRecommend === 'true',
    status: 'pending',
    progress: 0,
    progressStage: 'queued',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    result: null,
    error: null,
  };

  invalidInventoriesJobs.set(jobId, job);

  (async () => {
    try {
      job.status = 'running';
      job.progress = 1;
      job.progressStage = 'starting';
      job.result = await fetchInvalidInventories(userId, job.withRecommend, (progress, stage) => {
        job.progress = progress;
        job.progressStage = stage;
      });
      job.status = 'completed';
      job.progress = 100;
      job.progressStage = 'completed';
      job.finishedAt = new Date().toISOString();
    } catch (e) {
      job.status = 'failed';
      job.error = e.message;
      if (job.progress < 1) {
        job.progress = 1;
      }
      job.progressStage = 'failed';
      job.finishedAt = new Date().toISOString();
    } finally {
      setTimeout(() => {
        invalidInventoriesJobs.delete(jobId);
      }, INVALID_INVENTORIES_JOB_TTL_MS);
    }
  })();

  return res.status(202).json({
    success: true,
    data: {
      jobId,
      status: job.status,
      progress: job.progress,
      progressStage: job.progressStage,
    }
  });
}

exports.getInvalidInventoriesJobStatus = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['jobId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { jobId } = req.query;
  const job = invalidInventoriesJobs.get(jobId);
  if (!job) {
    return res.status(404).json({ success: false, message: 'Job not found or expired.' });
  }

  const payload = {
    jobId: job.jobId,
    userId: job.userId,
    status: job.status,
    progress: job.progress,
    progressStage: job.progressStage,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
  };

  if (job.status === 'completed') {
    payload.data = job.result;
  }

  return res.json({ success: true, data: payload });
}

exports.getLikesInventories = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { userId } = req.query;
  let sql='';

  const getInfoPromises = Object.keys(LIKE_SUPPORT_MARKETS).map(platform => {
    return new Promise((res) => {
      sql = `SELECT inventoryId, area, likeCount FROM ${platform}_inventory WHERE userId='${userId}' AND likeCount<>0;`
      pool.query(sql, (err, results) => {
        if (err) throw err;
        if(results.length === 0) return res([]);
        let retArr = [];
        _.forEach(results, item => {
          const { inventoryId, area, likeCount } = item;
          retArr.push({ inventoryId, likes: {market:`${MARKETS[platform]}_${area}`, likeCount} });
        })
        return res(retArr);
      })
    })
  })

  const getResults = await Promise.allSettled(getInfoPromises);
  let arrResults = [];
  getResults.forEach(result => {
    if (result.status === 'fulfilled') {
      if(result.value.length > 0) {
        arrResults.push(...result.value);
      }
    }
  });

  const ret = arrResults.reduce((acc, curr) => {
    let index = acc.findIndex(iter => iter.inventoryId === curr.inventoryId) 
    if (index === -1) {
      acc.push( { inventoryId: curr.inventoryId, likes: [] } );
      index = acc.length - 1;
    }
    acc[index].likes.push(curr.likes);
    return acc;
  }, []);

  return res.json({ success: true, data: ret});
}

exports.getInventoryItemById = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['inventoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { inventoryId } = req.query;
  const sql = 'SELECT * FROM inventory WHERE id=?'
  pool.query(sql, [inventoryId], async (err, results) => {
    if (err) throw err;
    if(results.length === 0) return res.status(400).json({success: false, message: Strings.invItemNotFound})
    _.forEach(results, item => {
      const { photos, thumbnails, tags } = item;
      item.photos = _.split(photos, ',');
      item.thumbnails = _.uniq(_.compact(_.split(thumbnails, ',')));
      item.tags = _.split(tags, ',');
    })

    let item = results[0];

    const assets = await BluebirdPromise.map(item.photos, async (photo, id) => {
      const fileExt = _.last(_.split(photo, "."));
      const s3Key = process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + item.id + "/" + photo;
      let thumbFile = photo.slice(0, photo.lastIndexOf('.'));
      thumbFile = thumbFile + "_thumb.jpg";
      const signedUri = await utils.getS3SignedUrl(s3Key);
      if (IMAGE_EXTENSIONS.includes(fileExt.toLowerCase())) {
        const thumbS3Key = item.thumbnails?.includes(thumbFile) ? process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + item.id + "/" + thumbFile : null;
        const thumbFileExist = await utils.checkFileExistence(thumbS3Key);
        const thumbUri = thumbFileExist ? await utils.getS3SignedUrl(thumbS3Key) : signedUri;
        return {
          s3Key, 
          thumbS3Key,
          type: "image/jpeg",
          fileName: photo,
          key: photo,
          uri: signedUri,
          thumbUri,
          thumbKey: thumbUri  // for web version
        };
      // else if (VIDEO_EXTENSIONS.includes(fileExt.toLowerCase())) {
      } else {
        return {
          s3Key,
          type: "video/mp4",
          fileName: photo,
          key: photo,
          uri: signedUri,
        };
      }
      // return null;
    });

    item.assets = _.compact(assets);
    return res.json({ success: true, data: item});
  })
}

exports.markInventoryAsSold = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'marketWithArea']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { inventoryId, marketWithArea, soldPrice } = req.body;
    const result = await this.markAsSold(inventoryId, marketWithArea, soldPrice);
    return res.json(result);
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getPMDelistStatus = async (req, res) => {
  try {
    // Validate required query parameters
    const validateResp = await utils.validateRequestBody(req.query, ["from", "to", "pmUserId"]);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { from, to, pmUserId } = req.query;

    // Base WHERE condition
    const condition = 'pmUserId = ? AND delistAt >= ? AND delistAt <= ?';

    // Combined SQL with separate delisted statuses
    const sql = `
      SELECT * FROM poshmark_delist WHERE ${condition} AND delisted = 1;
      SELECT * FROM poshmark_delist WHERE ${condition} AND delisted = 0;
    `;

    // Execute both queries with shared parameters
    const [results] = await promisePool.query(sql, [pmUserId, from, to, pmUserId, from, to]);

    const delisted = results[0] || [];
    const scheduled = results[1] || [];

    return res.json({
      success: true,
      data: {
        delisted,
        scheduled,
        delistedCount: delisted.length,
        delistScheduledCount: scheduled.length
      }
    });
  } catch (e) {
    console.error("getPMDelistStatus error:", e);
    return res.status(400).json({ success: false, message: e.message });
  }
}

async function getDelistScheduledDate(pmUserId) {
  let sql = 'SELECT delistAt FROM poshmark_delist WHERE pmUserId=? ORDER BY delistAt DESC;'
  const [items] = await promisePool.query(sql, [pmUserId]);

  const now = new Date();
  const minDelayMs = POSHMARK_DELIST_DELAY.minDelay * 60 * 1000;
  const maxDelayMs = POSHMARK_DELIST_DELAY.maxDelay * 60 * 1000;

  let scheduledTime = now;

  if (items.length > 0) {
    const baseTime = new Date(items[0].delistAt);
    const randomDelay = minDelayMs + Math.random() * (maxDelayMs - minDelayMs);
    const candidateTime = new Date(baseTime.getTime() + randomDelay);

    if (candidateTime > now) {
      scheduledTime = candidateTime;
    }
  }

  return scheduledTime;
}

exports.markAsSold = async (inventoryId, marketWithArea, soldPriceOn = "", itemId = null) => {
  try {
    if (typeof marketWithArea !== 'string') {
      throw new Error(Strings.invalidMarket);
    }
    let soldPrice = null, platformFee = null, itemHandlingCost = null, soldItemDiscount = null;
    let sql = 'SELECT userId, title, listedMarkets FROM inventory WHERE id=?'
    const [results] = await promisePool.query(sql, [inventoryId]);
    if (results.length === 0){
      throw new Error(Strings.invItemNotFound);
    }
    const { userId, title, listedMarkets } = results[0];
    const [settingsRows] = await promisePool.query('SELECT isDelistSoldItemEnabled FROM user_settings WHERE userId=?', [userId]);
    if (settingsRows.length > 0 && settingsRows[0].isDelistSoldItemEnabled === 0) {
      return { success: true, data: { inventoryId } };
    }
    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    let delistFailedMarkets = [];
    let delistScheduledMarkets = [];
    let arrySql = [];
    let arryParams = [];
    let delistPromises = [];

    for (const supportedArea of SUPPORTED_AREAS) {
      if (marketWithArea !== `${MARKETS.poshmark}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS.poshmark}_${supportedArea}`)) {
        delistPromises.push(new Promise(async(res, rej) => {
          try {
            //// comment instant delist, perform spread delist intead
            // await poshmarkAPIs.delistItemOnPoshmark(inventoryId, supportedArea, 'sold')

            sql = 'SELECT listedId FROM poshmark_inventory WHERE inventoryId=? AND area=?;'
            sql += 'SELECT * FROM poshmark_delist WHERE itemId=? AND area=?;'
            sql += 'SELECT * FROM poshmark_accounts WHERE userId=? AND area=?;';
            const [[items, exists, pmAccounts]] = await promisePool.query(sql, [inventoryId, supportedArea, itemId, supportedArea, userId, supportedArea]);
            if (items.length === 0) { throw new Error(Strings.invItemNotFound) }         
            if (pmAccounts.length === 0) { throw new Error(Strings.pmAccountNotFound) }         

            const {listedId} = items[0];
            const {pmUserId} = pmAccounts[0];
            if (!listedId) { throw new Error(Strings.itemIdNotFound) }
            
            if (exists.length === 0) {
              const delistAt = await getDelistScheduledDate(pmUserId);
              sql = 'INSERT INTO poshmark_delist (itemId, title, userId, pmUserId, inventoryId, area, delistAt, delisted) VALUES (?, ?, ?, ?, ?, ?, ?, ?);'
              await promisePool.query(sql, [listedId, title, userId, pmUserId, inventoryId, supportedArea, delistAt, 0]);
              delistScheduledMarkets.push(`${MARKETS.poshmark}_${supportedArea}`);
            }
            res();
          } catch(e) {
            console.log("delist failed on poshmark, inventoryId:", e, inventoryId); 
            delistFailedMarkets.push(`${MARKETS.poshmark}_${supportedArea}`);
            sql = `UPDATE poshmark_inventory SET delistStatus=? WHERE inventoryId=? AND area=?;`;
            promisePool.query(sql, [e.message, inventoryId, supportedArea]);
            if (e.message !== 'NotFoundError') {
              console.log("Send poshmark push notification: ", e.message);
              const fcmTitle = `${Strings.markAsSold} on ${MARKETS.poshmark} ${supportedArea.toUpperCase()}`
              const fcmBody = Strings.delistFailedPM + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
              utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
            }
            rej()
          }
        }));
      }
      if (marketWithArea !== `${MARKETS.mercari}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS.mercari}_${supportedArea}`)) {
        delistPromises.push(new Promise(async(res, rej) => {
          try {
            await mercariAPIs.delistItemOnMercariWithInvenId(inventoryId, supportedArea, 'sold');
            res();
          } catch(e) {
            console.log("delist failed on mercari, inventoryId:", e, inventoryId); 
            delistFailedMarkets.push(`${MARKETS.mercari}_${supportedArea}`);
            sql = `UPDATE mercari_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
            promisePool.query(sql, [e.message, inventoryId, supportedArea]);
            if (e.message !== 'Sorry, someone has already purchased this item! Changes can no longer be made.' && e.message !== 'Not found') {
              console.log("Send mercari push notification: ", e.message);
              const fcmTitle = `${Strings.markAsSold} on ${MARKETS.mercari} ${supportedArea.toUpperCase()}`
              const fcmBody = Strings.delistFailedMCR + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
              utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
            }
            rej();
          }
        }));
      }
      if (marketWithArea !== `${MARKETS.depop}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS.depop}_${supportedArea}`)) {
        delistPromises.push(new Promise(async(res, rej) => {
          try {
            await depopAPIs.delistItemOnDepopWithInvenId(inventoryId, supportedArea, 'sold');
            res();
          } catch(e) {
            console.log("delist failed on depop, inventoryId:", e, inventoryId); 
            delistFailedMarkets.push(`${MARKETS.depop}_${supportedArea}`);
            sql = `UPDATE depop_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
            promisePool.query(sql, [e.message, inventoryId, supportedArea]);
            if (e.message !== 'Not Found') {
              console.log("Send depop push notification: ", e.message);
              const fcmTitle = `${Strings.markAsSold} on ${MARKETS.depop} ${supportedArea.toUpperCase()}`
              const fcmBody = Strings.delistFailedDP + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
              utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
            }
            rej();
          }
        }));
      }
      if (marketWithArea !== `${MARKETS.ebay}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS.ebay}_${supportedArea}`)) {
        delistPromises.push(new Promise(async(res, rej) => {
          try {
            const resp = await ebayAPIs.delistItemOnEbayWithInvenId(inventoryId, supportedArea, 'sold');
            if (resp.message) {
              console.log("delist failed on ebay, inventoryId:", resp.message, inventoryId);
              delistFailedMarkets.push(`${MARKETS.ebay}_${supportedArea}`);
              sql = `UPDATE ebay_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
              promisePool.query(sql, [resp.message, inventoryId, supportedArea]);
              if (resp.message !== 'This item cannot be accessed because the listing has been deleted or you are not the seller.' && 
                  resp.message !== 'The auction has already been closed.') {
                    console.log("Send ebay push notification: ", resp.message);
                    const fcmTitle = `${Strings.markAsSold} on ${MARKETS.ebay} ${supportedArea.toUpperCase()}`
                    const fcmBody = Strings.delistFailedEB + `\n Title: "${_.truncate(title)}"` + `\n Error: ${resp.message}`;
                    utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
              }
            }
            res();
          } catch(e) {
            console.log("delist failed on ebay, inventoryId:", e, inventoryId);
            console.log("Send ebay push notification: ", e.message);
            delistFailedMarkets.push(`${MARKETS.ebay}_${supportedArea}`);
            sql = `UPDATE ebay_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
            promisePool.query(sql, [e.message, inventoryId, supportedArea]);
            const fcmTitle = `${Strings.markAsSold} on ${MARKETS.ebay} ${supportedArea.toUpperCase()}`
            const fcmBody = Strings.delistFailedEB + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
            utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
            rej();
          }
        }));
      }
      if (marketWithArea !== `${MARKETS.grailed}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS.grailed}_${supportedArea}`)) {
        delistPromises.push(new Promise(async(res, rej) => {
          try {
            await grailedAPIs.delistItemOnGrailedWithInvenId(inventoryId, "soldElsewhere", "", supportedArea, 'sold');
            res();
          } catch(e) {
            delistFailedMarkets.push(`${MARKETS.grailed}_${supportedArea}`);
            sql = `UPDATE grailed_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
            promisePool.query(sql, [e.message, inventoryId, supportedArea]);
            const fcmTitle = `${Strings.markAsSold} on ${MARKETS.grailed} ${supportedArea.toUpperCase()}`
            const fcmBody = Strings.delistFailedGD + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
            utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
            rej();
          }
        }));
      }
      // if (marketWithArea !== `${MARKETS_NOT_SUPPORT.vinted}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS_NOT_SUPPORT.vinted}_${supportedArea}`)) {
      //   delistPromises.push(new Promise(async(res, rej) => {
      //     try {
      //       await vintedAPIs.delistItemOnVinted(inventoryId, supportedArea, 'sold');
      //       res();
      //     } catch(e) {
      //       delistFailedMarkets.push(`${MARKETS_NOT_SUPPORT.vinted}_${supportedArea}`);
      //       sql = `UPDATE vinted_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
      //       promisePool.query(sql, [e.message, inventoryId, supportedArea]);
      //       const fcmTitle = `${Strings.markAsSold} on ${MARKETS_NOT_SUPPORT.vinted} ${supportedArea.toUpperCase()}`
      //       const fcmBody = Strings.delistFailedVD + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
      //       utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
      //       rej();
      //     }
      //   }));
      // }
      if (marketWithArea !== `${MARKETS.etsy}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS.etsy}_${supportedArea}`)) {
        delistPromises.push(new Promise(async(res, rej) => {
          try {
            await etsyAPIs.delistItemOnEtsyWithInvenId(inventoryId, supportedArea, 'sold');
            res();
          } catch(e) {
            delistFailedMarkets.push(`${MARKETS.etsy}_${supportedArea}`);
            sql = `UPDATE etsy_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
            promisePool.query(sql, [e.message, inventoryId, supportedArea]);
            const fcmTitle = `${Strings.markAsSold} on ${MARKETS.etsy} ${supportedArea.toUpperCase()}`
            const fcmBody = Strings.delistFailedET + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
            utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
            rej();
          }
        }));
      }
      // if (marketWithArea !== `${MARKETS_NOT_SUPPORT.shopify}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS_NOT_SUPPORT.shopify}_${supportedArea}`)) {
      //   delistPromises.push(new Promise(async(res, rej) => {
      //     try {
      //       await shopifyAPIs.delistItemOnShopify(inventoryId, supportedArea, 'sold');
      //       res();
      //     } catch(e) {
      //       delistFailedMarkets.push(`${MARKETS_NOT_SUPPORT.shopify}_${supportedArea}`);
      //       sql = `UPDATE shopify_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
      //       await promisePool.query(sql, [e.message, inventoryId, supportedArea]);
      //       const fcmTitle = `${Strings.markAsSold} on ${MARKETS_NOT_SUPPORT.shopify} ${supportedArea.toUpperCase()}`
      //       const fcmBody = Strings.delistFailedET + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
      //       utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
      //       rej();
      //     }
      //   }))
      // }
      if (marketWithArea !== `${MARKETS.whatnot}_${supportedArea}` && arrListedMarkets.includes(`${MARKETS.whatnot}_${supportedArea}`)) {
        delistPromises.push(new Promise(async(res, rej) => {
          try {
            await whatnotAPIs.delistItemOnWhatnotWithInvenId(inventoryId, supportedArea, 'sold');
            res();
          } catch(e) {
            delistFailedMarkets.push(`${MARKETS.whatnot}_${supportedArea}`);
            sql = `UPDATE whatnot_inventory SET delistStatus=? WHERE inventoryId=? AND area=?`;
            await promisePool.query(sql, [e.message, inventoryId, supportedArea]);
            const fcmTitle = `${Strings.markAsSold} on ${MARKETS.whatnot} ${supportedArea.toUpperCase()}`
            const fcmBody = Strings.delistFailedWN + `\n Title: "${_.truncate(title)}"` + `\n Error: ${e.message}`;
            utils.sendFCM(userId, fcmTitle, fcmBody, 'mark_sold', true);
            rej();
          }
        }))
      }
    }
    await Promise.allSettled(delistPromises);
    let itemDetails;
    const [marketName, area] = marketWithArea.split("_")
    if( marketName === MARKETS.poshmark){
      if (soldPriceOn) {
        soldPrice = soldPriceOn;
      } else {
        itemDetails = await poshmarkAPIs.getSoldItem(inventoryId, area);
        soldPrice = Number(itemDetails?.price ?? itemDetails?.prices?.listingPrice);
      }
      platformFee = utils.getPlatformFees(marketName, area, soldPrice);
      itemHandlingCost = null;
    } else if( marketName === MARKETS.mercari){
      itemDetails = await mercariAPIs.getSoldItem(inventoryId, area);
      const price = Number(itemDetails?.price ?? itemDetails?.prices?.listingPrice*100);
      soldPrice = price ? (price / 100) : null;
      platformFee = utils.getPlatformFees(marketName, area, soldPrice);
      const shipping = itemDetails?.shippingClass?.fee ?? itemDetails?.prices?.fee?.shipping;
      itemHandlingCost = shipping ? (shipping / 100) : null;
    } else if( marketName === MARKETS.depop){
      soldPrice = await depopAPIs.getSoldItem(inventoryId, area);
      soldPrice = Number(soldPrice);
      platformFee = utils.getPlatformFees(marketName, area, soldPrice);
      itemHandlingCost = null;
    } else if( marketName === MARKETS.ebay){
      soldPrice = await ebayAPIs.getSoldItem(inventoryId, area);
      soldPrice = Number(soldPrice);
      platformFee = utils.getPlatformFees(marketName, area, soldPrice, {id: itemDetails?.PrimaryCategory?.CategoryID, name: itemDetails?.PrimaryCategory?.CategoryName});
      itemHandlingCost = itemDetails?.ShippingDetails?.ShippingServiceOptions?.ShippingServiceCost;
    } else if( marketName === MARKETS.grailed){             
      itemDetails = await grailedAPIs.getSoldItem(inventoryId, area);
      soldPrice = Number(itemDetails?.price ?? itemDetails?.prices?.listingPrice);
      platformFee = utils.getPlatformFees(marketName, area, soldPrice);
      itemHandlingCost = itemDetails?.shippingAmount;   
    // } else if( marketName === MARKETS_NOT_SUPPORT.vinted){
    //   itemDetails = await vintedAPIs.getSoldItem(inventoryId, area);
    //   soldPrice = Number(itemDetails?.price?.amount ?? itemDetails?.prices?.listingPrice);
    //   platformFee = null; //vinted has no plaform fee
    //   itemHandlingCost = null;
    } else if( marketName === MARKETS.etsy){
      itemDetails = await etsyAPIs.getSoldItem(inventoryId, area);
      soldPrice = Number(itemDetails?.price ?? itemDetails?.prices?.listingPrice);
      platformFee = utils.getPlatformFees(marketName, area, soldPrice);
      itemHandlingCost = null;
    // } else if( marketName === MARKETS_NOT_SUPPORT.shopify){
    //   soldPrice = Number(await shopifyAPIs.getSoldItemPrice(inventoryId, area));
    //   platformFee = utils.getPlatformFees(marketName, area, soldPrice);
    //   itemHandlingCost = null;
    } else if (marketName === MARKETS.whatnot) {
      if (soldPriceOn) {
        soldPrice = soldPriceOn;
      } else {
        itemDetails = await whatnotAPIs.getSoldItem(inventoryId, area);
        soldPrice = Number(itemDetails?.price?.amount ?? itemDetails?.pricingInfo?.price?.amount);
        soldPrice = soldPrice ? (soldPrice / 100) : null;
      }
      platformFee = utils.getPlatformFees(marketName, area, soldPrice);
      itemHandlingCost = null;
    } else if( marketName === "Other"){
      soldPrice = soldPriceOn;
      platformFee = null;
      itemHandlingCost = null;
    }
    
    if (isNaN(soldPrice)){
      soldPrice = null;
    }

    arrySql.push('UPDATE inventory SET status=?, soldPlatform=?, soldDate=NOW(), soldPrice=?, delistFailedMarkets=?, delistScheduledMarkets=?, platformFee=?, soldItemDiscount=?, itemHandlingCost=COALESCE(?, itemHandlingCost) WHERE id=?')
    arryParams.push([LISTING_STATUS.sold, marketWithArea, soldPrice, JSON.stringify(delistFailedMarkets), JSON.stringify(delistScheduledMarkets), platformFee?.toFixed(2), soldItemDiscount, itemHandlingCost, inventoryId]);
    await promisePool.query(_.join(arrySql, '; '), _.flatten(arryParams));
    
    return { success: true, data: { inventoryId } }
  } catch(e) {
    console.error("====== Exception in mark as sold:", e)
    throw e;
  }
}

exports.markInventoryAsActive = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'soldPlatform']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { inventoryId, soldPlatform } = req.body;
    const [marketName, area] = soldPlatform.split("_");
    let sql;
    let arrListedMarkets = [];
    if (marketName === MARKETS.poshmark) {
      const relistedId = await poshmarkAPIs.copySoldItemOnPoshmark(inventoryId, area);
      if (relistedId) {
        sql = 'UPDATE poshmark_inventory SET listedId=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?;';
        await promisePool.query(sql, [relistedId, inventoryId, area]);
        arrListedMarkets = [soldPlatform];
      }
    } else if (marketName === MARKETS.ebay) {
      let relistedId;
      try {
        relistedId = await ebayAPIs.relistSoldItem(inventoryId, area);
      } catch (e) {
        if(e.message.includes("It looks like this listing is for an item you already have on eBay:")){
          relistedId = "existing";
        } else {
          throw e;
        }
      }
      if (relistedId) {
        sql = 'UPDATE ebay_inventory SET listedId=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?;';
        await promisePool.query(sql, [relistedId, inventoryId, area]);
        arrListedMarkets = [soldPlatform];
      }
    } 
    
    sql = 'UPDATE inventory SET status=?, listedMarkets=? WHERE id=?';
    await promisePool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrListedMarkets), inventoryId]);
    
    return res.json({ success: true, data: { inventoryId } });
  } catch(e) {
    console.log("========mark as active err:", e);
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.copyInventoryItem = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { inventoryId } = req.body;

  try {
    const sql = 'SELECT * FROM inventory WHERE id=? LIMIT 1'
    const [results] = await promisePool.query(sql, [inventoryId]);
    if (results.length === 0) return res.status(400).json({success: false, message: Strings.invItemNotFound});
    const oldItem = results[0];

    const sqlInsert = 'INSERT INTO inventory (userId, photos, thumbnails, title, description, brand, itemCondition, sku, tags, ' +
    'primaryColor, secondaryColor, listingPrice, originPrice, costPrice, currencyCode, internalNotes, status, upc, ' +
    'rnNumber, incompleteMarkets, purchasePrice, itemHandlingCost, itemAdditionalCost, itemLocation, itemPurchaseDate) VALUES ' + 
    '(?, ?, ?, ?, ?, ?, ?, ?, ?, ' +
    '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    const queryParams = [oldItem.userId, oldItem.photos, oldItem.thumbnails, oldItem.title, oldItem.description, oldItem.brand, oldItem.itemCondition, oldItem.sku, oldItem.tags,
      oldItem.primaryColor, oldItem.secondaryColor, oldItem.listingPrice, oldItem.originPrice, oldItem.costPrice, oldItem.currencyCode, oldItem.internalNotes, LISTING_STATUS.draft, oldItem.upc,
      oldItem.rnNumber, oldItem.incompleteMarkets, oldItem.purchasePrice, oldItem.itemHandlingCost, oldItem.itemAdditionalCost, oldItem.itemLocation, oldItem.itemPurchaseDate];

    const [{ insertId }] = await promisePool.query(sqlInsert, queryParams);
    const [newResults] = await promisePool.query(sql, [insertId]);
    if (newResults.length === 0) return res.status(400).json({success: false, message: Strings.invItemNotFound});
    const item = newResults[0];


    const downloadDir = 'public/assets/inventory/' + oldItem.id;
    if (!fs.existsSync(downloadDir)) {
      fs.mkdirSync(downloadDir);
    }
    
    function isVideoFile(fileName) {
      const videoExtensions = ['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.mpeg', '.mpg'];
      const extension = fileName.toLowerCase().split('.').pop(); 
      return videoExtensions.includes(`.${extension}`);
    }

    const assets = [...(_.uniq(_.compact(_.split(oldItem.photos, ',')))), ...(_.uniq(_.compact(_.split(oldItem.thumbnails, ','))))];
    const picDownPromises = _.map(assets, fileName => {
      return new Promise(async (res, rej) => {
        const fileUrl = await utils.getS3SignedUrl(utils.getS3InventoryKey(oldItem.id, fileName));
        try {
          await utils.downloadFile(fileUrl, downloadDir, fileName);
          
          // Upload file to S3 storage
          const destPath = downloadDir + '/' + fileName;
          res(await utils.uploadImageToS3_All(utils.getS3InventoryKey(item.id, fileName), destPath, !isVideoFile(fileName), false))
        } catch (e) {
          rej(e);
        }
      })
    });

    (await Promise.allSettled(picDownPromises));
    
    const { tags } = item;
    const photos = _.uniq(_.compact(_.split(item.photos, ',')));
    const thumbnails = _.uniq(_.compact(_.split(item.thumbnails, ',')));
    const thumbnailUrl = await getThumbnailUrl(item.id, thumbnails, photos);
    
    return res.json({ success: true, data: { ...item, photos, thumbnails, tags: _.split(tags, ','), thumbnailUrl } });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: e.response?.data?.message || e.message })
  }
}

exports.updateUserProfile = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['fullName', 'username', 'oldEmail', 'newEmail']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { fullName, username, oldEmail, newEmail } = req.body;
  const sql = 'UPDATE users SET fullName=?, username=?, email=? WHERE email=?';
  const queryParams = [fullName, username, newEmail, oldEmail];
  pool.query(sql, queryParams, (err) => {
    if (err) throw err;
    return res.json({ success: true })
  });
}

exports.uploadUserImage = async (req, res) => {
  const uploadDir = 'public/assets/user';
  if (!(await fs.exists(uploadDir))) {
    await fs.mkdir(uploadDir);
  }
  const form = new multiparty.Form({ uploadDir });
  form.parse(req, async (err, fields, files) => {
    if (err) return res.status(400).json({ success: false, message: err.message });
    if (!files.file || files.file.length === 0) {
      return res.status(400).json({ success: false, message:  Strings.filesRequired });
    }
    try {
      const file = files.file[0];
      const userId = fields.userId ? fields.userId[0] : null;
      if (!userId) {
        return res.status(400).json({ success: false, message: Strings.userNotFound });
      }
      const userImagePath = uploadDir + '/' + userId;
      if (!(await fs.exists(userImagePath))) {
        await fs.mkdir(userImagePath);
      } else {
        await fs.emptyDir(userImagePath);
      }
      const filename = fields.fileName ? fields.fileName[0] : file.originalFilename;
      const filePath = userImagePath + '/' + filename;
      fs.rename(file.path, filePath, err => {
        if (err) throw err;
        const fileURL = _.replace(filePath, 'public', '');
        const sql = 'UPDATE users SET image=? WHERE id=?';
        pool.query(sql, [fileURL, userId], (err) => {
          if (err) throw err;
          return res.json({ success: true, data: fileURL });
        });
      });
    } catch(e) {
      return res.status(400).json({ success: false, message: e.message });
    }
  })
}

exports.getActiveListings = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['userId', 'offset', 'limit']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, offset, limit } = req.query;
  const sql = 'SELECT * FROM inventory WHERE userId=? AND status=? ORDER BY createdAt DESC LIMIT ? OFFSET ?; SELECT COUNT(*) AS totalCount FROM inventory WHERE userId=? AND status=?';
  pool.query(sql, [userId, LISTING_STATUS.active, parseInt(limit), parseInt(offset), userId, LISTING_STATUS.active], async (err, results) => {
    if (err) throw err;
    const newData = [];
    for (const item of results[0]) {
      const { tags } = item;
      const photos = _.uniq(_.compact(_.split(item.photos, ',')));
      const thumbnails = _.uniq(_.compact(_.split(item.thumbnails, ',')));
      let thumb_existence = false;
      if (thumbnails?.[0]) {
        thumb_existence = await utils.checkFileExistence(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + thumbnails?.[0]);
      }
      const thumbnailUrl = thumb_existence ? await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + thumbnails?.[0]) : await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + photos[0]);
      let arrListedMarkets = item.listedMarkets ? JSON.parse(item.listedMarkets) : [];
      arrListedMarkets = arrListedMarkets.filter(m => !m.includes('Kidizen'));
      const listedMarkets = JSON.stringify(arrListedMarkets);
      newData.push({ ...item, listedMarkets, photos, thumbnails, tags: _.split(tags, ','), thumbnailUrl});
    }
    const totalCount = results[1][0]['totalCount'];
    return res.json({ success: true, data: newData, totalCount, offset });
  });
}

exports.findDuplicateItem = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['userId', 'market', 'itemId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, market, itemId} = req.query;
  const lowerMarket = _.toLower(market);
  let sql = `SELECT inv.id, inv.title FROM ${lowerMarket}_inventory ma LEFT JOIN inventory inv ON (ma.userId=inv.userId AND ma.inventoryId=inv.id) WHERE ma.userId=? AND ma.listedId=? AND (ma.importedAs<>"draft" OR ma.importedAs is NULL);`
  pool.query(sql, [userId, itemId], (err, results) => {
    if (err) throw err;
    if ( results.length === 0 ) return res.json({ success: false, data:{id:null, title:null} });
    if ( results.length > 0 ) {
      const { id, title } = results[0];
      return res.json({ success: true, data:{id, title}});
    }
  });
}

exports.getMarketInfoForView = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['market', 'inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { market, inventoryId, area} = req.query;
  const lowerMarket = _.toLower(market);
  let sql;
  let selectFields = ['listedId']
  if (lowerMarket === MARKETS.depop.toLowerCase()) {
    selectFields.push(`${lowerMarket}Slug`)
    selectFields.push('userId');
    selectFields.push('area');
  }
  selectFields.push('updatedAt');
  selectFields.push('updatedBy');
  sql = `SELECT ${_.join(selectFields, ', ')} FROM ${lowerMarket}_inventory WHERE inventoryId=? AND area=?`;
  
  const [results] = await promisePool.query(sql, [inventoryId, area]);
  if (results.length === 0) {
    return res.json({ success: true, data: { listedId: null } });
  }
  let data = results[0];
  // if (lowerMarket === MARKETS_NOT_SUPPORT.shopify.toLowerCase()) {
  //   sql = 'SELECT shUsername FROM shopify_accounts WHERE userId=? AND country=?'
  //   const [shopifyAccounts] = await promisePool.query(sql, [results[0].userId, results[0].area]);
  //   data['shUsername'] = shopifyAccounts[0]?.shUsername;
  // }
  return res.json({ success: true, data });
}

exports.getDelistInfoForView = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['market', 'inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { market, inventoryId, area} = req.query;
  const lowerMarket = _.toLower(market);
  let sql = `SELECT delistStatus FROM ${lowerMarket}_inventory WHERE inventoryId=? AND area=?`;
  
  pool.query(sql, [inventoryId, area], (err, results) => {
    if (err) throw err;
    if (results.length === 0) return res.json({ success: false, data:null });
    return res.json({ success: true, data: results[0]});
  });
}

exports.getDelistScheduleInfo = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { inventoryId, area} = req.query;
  let sql = `SELECT delistAt FROM poshmark_delist WHERE inventoryId=? AND area=?`;
  
  pool.query(sql, [inventoryId, area], (err, results) => {
    if (err) throw err;
    if (results.length === 0) return res.json({ success: false, data:null });
    return res.json({ success: true, data: results[0]});
  });
}

exports.getStatistics = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['userId', 'dateFrom', 'dateTo', 'prevDateFrom']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, dateFrom, dateTo, prevDateFrom} = req.query;
  try{
    const sql = 
      `SELECT count(*) as count FROM inventory WHERE userId=? AND (soldDate >= '${dateFrom}') AND (soldDate < '${dateTo}') AND status="sold";` +
      `SELECT count(*) as count FROM inventory WHERE userId=? AND (soldDate >= '${prevDateFrom}') AND (soldDate < '${dateFrom}') AND status="sold";`+
      `SELECT count(*) as count FROM inventory WHERE userId=? AND (createdAt >= '${dateFrom}') AND (createdAt < '${dateTo}') AND (status="sold" OR status="active");` + 
      `SELECT count(*) as count FROM inventory WHERE userId=? AND (createdAt >= '${prevDateFrom}') AND (createdAt < '${dateFrom}') AND (status="sold" OR status="active");` + 
      `SELECT SUM(soldPrice) as sum FROM inventory WHERE userId=? AND (soldDate >= '${dateFrom}') AND (soldDate < '${dateTo}') AND status="sold";` +
      `SELECT SUM(soldPrice) as sum FROM inventory WHERE userId=? AND (soldDate >= '${prevDateFrom}') AND (soldDate < '${dateFrom}') AND status="sold";`+
      '';
    const [results] = await promisePool.query(sql, Array(sql.split(";").length - 1).fill(userId));
    const salesCur = results[0][0]['count'];
    const salesPrev = results[1][0]['count'];
    const listingsCur = results[2][0]['count'];
    const listingsPrev = results[3][0]['count'];
    const revenueCur = results[4][0]['sum'] ?? 0;
    const revenuePrev = results[5][0]['sum'] ?? 0;
    return res.json({ success: true, data: {salesCur, salesPrev, listingsCur, listingsPrev, revenueCur, revenuePrev} });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getStatisticsForGraph = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['userId', 'period']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, period, curDate} = req.query;
  const currentDate = curDate ?? moment().format("YYYY-MM-DD");

  try {
    period = parseInt(period)
  } catch (e) {
    return res.status(400).json({success: false, message: Strings.incorrectData})
  }
  try{
    let sql = ""
    let queryParams = []
    for (let i = 0; i <= period; i++) {
      sql += 
      `SELECT count(*) as salesCount FROM inventory WHERE userId=? AND (soldDate < DATE_SUB('${currentDate}', INTERVAL ${i} DAY)) AND status="sold";`+
      `SELECT count(*) as activeListingsCount FROM inventory WHERE userId=? AND (createdAt < DATE_SUB('${currentDate}', INTERVAL ${i} DAY)) AND status="active";` + 
      `SELECT SUM(soldPrice) as revenue FROM inventory WHERE userId=? AND (soldDate < DATE_SUB('${currentDate}', INTERVAL ${i} DAY)) AND status="sold";`+
      '';
      queryParams =  queryParams.concat(Array(3).fill(userId))
    }
    
    pool.query(sql, queryParams, (err, results) => {
      if (err) throw err;
      const salesCount = []
      const activeListingsCount = []
      const revenues = []

      for (let i = 0; i <= period; i++) {
        salesCount.push(results[3 * i][0]['salesCount']);
        activeListingsCount.push(results[(3 * i) + 1][0]['activeListingsCount']);
        revenues.push(results[(3 * i) + 2][0]['revenue'] ?? 0);
      }

      return res.json({ success: true, data: { salesCount, activeListingsCount, revenues } });
    })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getAnalytics = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['userId', 'dateFrom', 'dateTo']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, dateFrom, dateTo} = req.query;
  try {
    let sql = ""
    Object.values(MARKETS).forEach((market) => {
      sql += `SELECT count(*) as count FROM inventory WHERE userId=? AND (createdAt >= '${dateFrom}') AND (createdAt < '${dateTo}')  AND listedMarkets like "%${market}%";`
      sql += `SELECT count(*) as count FROM inventory WHERE userId=? AND status='sold' AND (soldDate >= '${dateFrom}') AND (soldDate < '${dateTo}') AND soldPlatform like "%${market}%";`
    })

    // Get info for items sold on other marketplace
    sql += `SELECT count(*) as count FROM inventory WHERE userId=? AND status='sold' AND (soldDate >= '${dateFrom}') AND (soldDate < '${dateTo}') AND soldPlatform like "Other";`
    
    pool.query(sql, Array(sql.split(";").length - 1).fill(userId), (err, results) => {
      if (err) throw err;
      const poshCount = results[0][0]['count'];
      const poshSaleCount = results[1][0]['count'];
      const ebayCount = results[2][0]['count'];
      const ebaySaleCount = results[3][0]['count'];
      const mercariCount = results[4][0]['count'];
      const mercariSaleCount = results[5][0]['count'];
      const depopCount = results[6][0]['count'];
      const depopSaleCount = results[7][0]['count'];
      const whatnotCount = results[8][0]['count'];
      const whatnotSaleCount = results[9][0]['count'];
      const grailedCount = results[10][0]['count'];
      const grailedSaleCount = results[11][0]['count'];
      const etsyCount = results[12][0]['count'];
      const etsySaleCount = results[13][0]['count'];
      const otherSaleCount = results[14][0]['count'];
      // const kidizenCount = results[8][0]['count'];
      // const kidizenSaleCount = results[9][0]['count'];
      // const vintedCount = results[12][0]['count'];
      // const vintedSaleCount = results[13][0]['count'];
      // const shopifyCount = results[16][0]['count'];
      // const shopifySaleCount = results[17][0]['count'];
      return res.json({ 
        success: true, 
        data: {
          poshCount, 
          poshSaleCount, 
          mercariCount, 
          mercariSaleCount, 
          depopCount, 
          depopSaleCount, 
          ebayCount, 
          ebaySaleCount, 
          whatnotCount,
          whatnotSaleCount, 
          grailedCount, 
          grailedSaleCount, 
          etsyCount, 
          etsySaleCount, 
          otherSaleCount,
          // kidizenCount, 
          // kidizenSaleCount, 
          // vintedCount, 
          // vintedSaleCount, 
          // shopifyCount,
          // shopifySaleCount, 
        } 
      });
    });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.createSubscription = async (req, res) => {
  return res.status(400).json({ success: false, message: Strings.notAllowsCreateSubscription })
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'itemCount']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, subscriptionType, itemCount, couponCode } = req.body;
  let sql = 'SELECT sCusId, referredCode, usedFirstAffiliate FROM users WHERE id=?';
  pool.query(sql, [userId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.userNotFound });
    const { sCusId, referredCode, usedFirstAffiliate } = results[0];
    if (!sCusId) return res.status(400).json({ success: false, message: Strings.invalidStripeCustomerId });
    try {
      let subscription;
      if (!referredCode || !!couponCode) {
        let couponId = null;
        couponCode = _.trim(couponCode);
        if (!!couponCode) {
          try {
            const couponDetails = await Promise.any([stripeAPIs.getCouponDetails(stripe, couponCode), stripeAPIs.getCouponDetailsFromPromoCode(stripe, couponCode)]);
            couponId = couponDetails?.id
          } catch (e) {
            return res.status(400).json({ success: false, message: Strings.invalidCouponCode });
          }
        }
        subscription = await stripeAPIs.createSubscription(stripe, sCusId, subscriptionType, itemCount, couponId);
      } else {
        if (subscriptionType === SUBSCRIBE_TYPES.crosslisting) {
          sql = 'SELECT affiliateType, affiliateDiscountRate FROM users WHERE referralCode=?'
          const [results] = await promisePool.query(sql, [referredCode]);
          let affiliateType, affiliateDiscountRate;
          if (results.length === 0) {
            const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getAffiliateTypeAndRate", { params: { referralCode: referredCode } })
            affiliateType = resp.data.data.affiliateType;
            affiliateDiscountRate = resp.data.data.affiliateDiscountRate;
          } else {
            affiliateType = results[0].affiliateType;
            affiliateDiscountRate = results[0].affiliateDiscountRate;
          }
          if (!!affiliateDiscountRate && (affiliateType === AFFILIATE_TYPE.recurring || (affiliateType === AFFILIATE_TYPE.firstMonth && !usedFirstAffiliate))) {
            if (affiliateType === AFFILIATE_TYPE.firstMonth) {
              couponCode = `CLAFF${affiliateDiscountRate}OFFONCE`
            } else if (affiliateType === AFFILIATE_TYPE.recurring) {
              couponCode = `CLAFF${affiliateDiscountRate}OFFFOREVER`
            }
            try {
              await stripeAPIs.getCouponDetails(stripe, couponCode);
            } catch (e) {
              if (_.startsWith(e.message, "No such coupon")) {
                const duration = affiliateType === AFFILIATE_TYPE.firstMonth ? 'once' : 'forever'
                await stripeAPIs.createPercentCoupon(stripe, couponCode, affiliateDiscountRate, 'USD', duration);
              } else {
                return res.status(400).json({ success: false, message: e.message });
              }
            }
            sql = 'UPDATE users SET usedFirstAffiliate=1 WHERE id=?';
            pool.query(sql, [userId]);
          }
        }
        subscription = await stripeAPIs.createSubscription(stripe, sCusId, subscriptionType, itemCount, couponCode);
      }
      
      return res.json({
        success: true,
        data: {
          subscriptionId: subscription.id,
          clientSecret: subscription.latest_invoice.payment_intent?.client_secret,
          paid: subscription.latest_invoice.paid
        }
      })
    } catch (e) {
      return res.status(400).json({ success: false, message: e.message });
    }
  });
}

exports.updateSubscription = async (req, res) => {
  return res.status(400).json({ success: false, message: Strings.notAllowsUpdateSubscription })
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'subscriptionId', 'itemCount']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, subscriptionId, subscriptionType, itemCount } = req.body;
  let sql;
  if (subscriptionType === SUBSCRIBE_TYPES.crosslisting) {
    sql = 'SELECT totalCount FROM users WHERE id=?'
  } else if (subscriptionType === SUBSCRIBE_TYPES.relisting) {
    sql = 'SELECT relistingCount FROM users WHERE id=?'
  } else if (subscriptionType === SUBSCRIBE_TYPES.magiscriptor) {
    sql = 'SELECT mgTotalCount FROM users WHERE id=?'
  }
  pool.query(sql, [userId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) return res.status(400).json({ success: false, message: 'Cannot find the user' });
    if ((subscriptionType === SUBSCRIBE_TYPES.crosslisting && results[0].totalCount === itemCount) || 
        (subscriptionType === SUBSCRIBE_TYPES.relisting && results[0].relistingCount === itemCount) || 
        (subscriptionType === SUBSCRIBE_TYPES.magiscriptor && results[0].mgTotalCount === itemCount)) {
      return res.status(400).json({ success: false, message: Strings.alreadySubscribed });
    }
    try {
      const subscription = await stripeAPIs.retrieveSubscription(stripe, subscriptionId);
      const subscriptionItems = subscription.items.data;
      let priceId;
      if (subscriptionType === SUBSCRIBE_TYPES.crosslisting) {
        priceId = process.env[`STRIPE_CL_PRICE_ID_${itemCount}`]
      } else if (subscriptionType === SUBSCRIBE_TYPES.relisting) {
        priceId = process.env[`STRIPE_RELISTING_PRICE_ID_${itemCount}`]
      } else if (subscriptionType === SUBSCRIBE_TYPES.magiscriptor) {
        priceId = process.env[`STRIPE_MG_PRICE_ID_${itemCount}`]
      }
      const params = {
        cancel_at_period_end: false,
        proration_behavior: 'always_invoice',
        items: [
          {
            id: subscriptionItems[0].id,
            price: priceId
          }
        ]
      }
      await stripeAPIs.updateSubscription(stripe, subscriptionId, params);
      return res.json({ success: true })
    } catch(e) {
      return res.status(400).json({ success: false, message: e.message });
    }
  });
}

exports.unsubscribe_merge = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['subscriptionId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { subscriptionId } = req.body;
  try {
    if (!subscriptionId) {
      return res.status(400).json({ success: false, message: Strings.subscriptionNotFound });
    }
    await stripeAPIs.cancelSubscription(stripe, subscriptionId);
    return res.json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getStripeSubscription_merge = async (req, res) => {
  const validateRes = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateRes.success) {
    return res.status(400).json(validateRes);
  }
  const { userId } = req.query;
  try {
    let sql = 'SELECT sCusId FROM users WHERE id=?'
    const [users] = await promisePool.query(sql, [userId]);
    if (users.length === 0) {
      return res.status(400).json({ success: false, message: Strings.userNotFound });
    }
    const { sCusId } = users[0];
    
    const userSubscriptionList = await stripeAPIs.retrieveSubscriptionList(stripe, sCusId);
    if (!userSubscriptionList?.data) {
      return res.json({ success: true, data: null });
    }
    const CL_PRICE_IDS = [
      process.env.STRIPE_CL_PRICE_ID_100,
      process.env.STRIPE_CL_PRICE_ID_150,
      process.env.STRIPE_CL_PRICE_ID_250,
      process.env.STRIPE_CL_PRICE_ID_350,
      process.env.STRIPE_CL_PRICE_ID_500,
      process.env.STRIPE_CL_PRICE_ID_600,
      process.env.STRIPE_CL_PRICE_ID_750,
      process.env.STRIPE_CL_PRICE_ID_1200,
      process.env.STRIPE_CL_PRICE_ID_2000,
      process.env.STRIPE_CL_PRICE_ID_4000
    ];
    const userSubscriptionNormal = userSubscriptionList.data.find((subscription) => CL_PRICE_IDS.includes(subscription.plan.id))
    let userSubscriptionNormalInvoice, userSubscriptionUpcomingInvoice, paymentDetails;
    if (!userSubscriptionNormal) {
      userSubscriptionNormalInvoice = false;
      userSubscriptionUpcomingInvoice = false;
    } else {
      try {
        const result = await Promise.all([
          stripeAPIs.retrieveInvoice(stripe, userSubscriptionNormal.latest_invoice),
          stripeAPIs.retrieveUpcomingInvoice(stripe, userSubscriptionNormal.id, sCusId),
          stripeAPIs.getPaymentMethods(stripe, sCusId),
          stripeAPIs.getStripeCustomer(stripe, sCusId)
        ])
        userSubscriptionNormalInvoice = result[0];
        userSubscriptionUpcomingInvoice = result[1];
        const paymentMethods = result[2];
        const stripeUser = result[3];
        paymentDetails = paymentMethods?.find(p => p.id === stripeUser.invoice_settings.default_payment_method);
      } catch (e) {
  
      }
    }
    const userSubscriptionNormalPaymentIntent = userSubscriptionNormalInvoice
        ? await stripeAPIs.retrievePaymentIntents(stripe, userSubscriptionNormalInvoice.payment_intent)
            .catch((err) => false)
        : false;
  
    const userSubscriptionNormalPaymentStatus = userSubscriptionNormalInvoice
        ? userSubscriptionNormalInvoice.status === "paid"
        : false;
    
    let productId;
    const planId = userSubscriptionNormal?.plan?.id;
    if (planId === process.env.STRIPE_CL_PRICE_ID_100 || planId === process.env.STRIPE_CL_PRICE_ID_150) {
      productId = 'crosslisting_basic_10';
    } else if (planId === process.env.STRIPE_CL_PRICE_ID_250 || planId === process.env.STRIPE_CL_PRICE_ID_350) {
      productId = 'crosslisting_silver_15'
    } else if (planId === process.env.STRIPE_CL_PRICE_ID_500 || planId === process.env.STRIPE_CL_PRICE_ID_600) {
      productId = 'crosslisting_gold_20'
    } else if (planId === process.env.STRIPE_CL_PRICE_ID_750) {
      productId = 'crosslisting_pro_20'
    } else if (planId === process.env.STRIPE_CL_PRICE_ID_1200 || planId === process.env.STRIPE_CL_PRICE_ID_2000 || planId === process.env.STRIPE_CL_PRICE_ID_4000) {
      productId = 'crosslisting_enterprise_20'
    }
    if (!productId) {
      return res.json({
        success: true,
        data: null
      })
    }
    return res.json({ 
      success: true, 
      data: {
        subscriptionId: userSubscriptionNormal?.id,
        amountPaid: userSubscriptionNormalInvoice?.amount_paid,
        productId,
        isOldPlan: true,
        renewAt: userSubscriptionNormal?.current_period_end,
        normal: userSubscriptionNormal,
        normalInvoice: userSubscriptionNormalInvoice,
        normalPaymentIntent: userSubscriptionNormalPaymentIntent,
        normalPaymentStatus: userSubscriptionNormalPaymentStatus,
        upcomingInvoice: userSubscriptionUpcomingInvoice,
        paymentDetails
      } 
    })
  } catch (e) {
    console.log("getStripeSubscription_merge err: ", e);
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getCouponDetails = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['coupon']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    let { coupon } = req.query;
    coupon = _.trim(coupon);
    const details = await Promise.any([stripeAPIs.getCouponDetails(stripe, coupon), stripeAPIs.getCouponDetailsFromPromoCode(stripe, coupon)]);
    return res.json({ success: true, data: details });
  } catch(e) {
    return res.status(400).json({ success: false, message: Strings.invalidCouponCode });
  }
}

exports.applyCoupon = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['subscriptionId', 'coupon']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { subscriptionId, coupon } = req.body;
  try {
    const details = await Promise.any([stripeAPIs.getCouponDetails(stripe, coupon), stripeAPIs.getCouponDetailsFromPromoCode(stripe, coupon)]);
    if (!details) {
      return res.status(400).json({ success: false, message: Strings.invalidCouponCode });
    }
    await stripeAPIs.updateSubscription(stripe, subscriptionId, {
      coupon: details.id
    })
    return res.json({
      success: true,
      data: {
        subscriptionId
      }
    })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message })
  }
}

exports.deleteAccount = async (req, res) => {
  let { userId, email } = req.body;
  if (!userId && !email) {
    return res.status(400).json({ success: false, message: "User id or email is required field." })
  }
  if (!userId && email) {
    userId = await utils.getUserIdFromEmail(email);
  }
  let sql = utils.deleteUserDataQueries(userId);
  sql = sql + ';' + `DELETE FROM users WHERE id=${userId}`

  pool.query(sql, (err) => {
    if (err) throw err;
    utils.deleteAllInventories(userId);
    sql = 'SELECT subscriptionId, subscriptionType FROM subscriptions WHERE userId=? AND status=?; SELECT proxyPort FROM proxyrack_ports WHERE userId=?'
    pool.query(sql, [userId, SUBSCRIBE_STATUS.active, userId], (err, results) => {
      if (err) throw err;
      if (results[0].length > 0) {
        results[0].forEach(sub => {
          const { subscriptionId, subscriptionType } = sub;
          if (subscriptionType.includes("SIDEKICK_")) {
            stripeAPIs.cancelSubscription(pskStripe, subscriptionId).catch(e => { console.log("Cancel subscription err: ", e) });
          } else {
            stripeAPIs.cancelSubscription(stripe, subscriptionId).catch(e => { console.log("Cancel subscription err: ", e) });
          }
        })
        pool.query("DELETE FROM subscriptions WHERE userId=?", [userId])
      }
      if (results[1].length > 0) {
        results[1].forEach(result => {
          const { proxyPort } = result;
          utils.releaseProxyRack({ port: proxyPort });
        })
        pool.query("UPDATE proxyrack_ports SET userId=NULL WHERE userId=?", [userId])
      }
    });
    return res.json({ success: true });
  })
}

exports.fillProxies = (req, res) => {
  const countries = ['US', 'CA', 'GB'];
  countries.forEach(async country => {
    let proxies = [];
    const path = `./${country}-proxies.txt`;
    (await fs.readFile(path, 'utf-8')).split(/\r?\n/).forEach((line) => {
      proxies.push(line);
    });
    let tableArray = ['poshmark_accounts', 'mercari_accounts', 'depop_accounts', 'ebay_accounts', 'kidizen_accounts', 'grailed_accounts', 'vinted_accounts', 'etsy_accounts', 'shopify_accounts'];
    tableArray.forEach((tableName) => {
      const sql = `UPDATE ${tableName} SET proxy=NULL WHERE proxy IS NOT NULL`;
      pool.query(sql);
    });
    let queryArr = [];
    let queryParams = [];
    proxies.map(proxy => {
      queryArr.push('INSERT INTO proxies (proxy, country) VALUES (?, ?)')
      queryParams.push([proxy, country]);
    });
    const sql = 'DELETE FROM proxies WHERE country=?';
    pool.query(sql, [country], (err) => {
      if (err) throw err;
      if (queryArr.length > 0) {
        pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
          if (err) throw err;
        })
      }
    })  
  })
  return res.json({ success: true });
}

exports.updateFCMToken = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'token']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, token } = req.body;
  const sql = 'UPDATE users SET fcmToken=? WHERE id=?';
  pool.query(sql, [token, userId], (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
}

exports.getNotifications = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId} = req.query;

  const sql = "SELECT id, title, body, hasSeen, createdAt FROM alerts WHERE (userId=? OR userId IS NULL) AND createdAt > CURRENT_DATE() - INTERVAL 15 DAY ORDER BY createdAt DESC";

  pool.query(sql, [userId], (err, results) => {
    if (err) throw err;
    return res.json({ success: true, data: results });
  });
}

exports.updateLastSeenNotificationId = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'alertId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, alertId } = req.body;
  const sql = 'INSERT INTO alerts_last_seen (userId, alertId) VALUES (?, ?) ON DUPLICATE KEY UPDATE alertId=?'
  pool.query(sql, [userId, alertId, alertId], (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
}

exports.getUnreadAlertCount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.query;
  try {
    let sql = 'SELECT alertId AS lastSeenId FROM alerts_last_seen WHERE userId=?; SELECT id AS alertId, title, body FROM alerts WHERE userId=? ORDER BY createdAt DESC;'
    const [results] = await promisePool.query(sql, [userId, userId]);
    if (results[0].length === 0) {
      return res.json({ success: true, data: { unseenCount: results[1].length, title: results[1][0]?.title, body: results[1][0]?.body, lastId: results[1][0]?.alertId } });
    }
    if (results[1].length === 0) {
      return res.json({ success: true, data: { unseenCount: 0 } });
    }
    const { lastSeenId } = results[0][0];
    const index = results[1].findIndex((r) => r.alertId === lastSeenId);
    if (index === -1) {
      return res.json({ success: true, data: { unseenCount: results[1].length, title: results[1][0]?.title, body: results[1][0]?.body, lastId: results[1][0]?.alertId } });
    }
    return res.json({ success: true, data: { unseenCount: index, title: results[1][0]?.title, body: results[1][0]?.body, lastId: results[1][0]?.alertId } });
  } catch (e) {
    console.log(e);
    throw e;
  }
}

exports.updateRelistingSetting = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'market', 'country', 'setting']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, market, country, setting } = req.body;
  // if (market === MARKETS_NOT_SUPPORT.vinted && setting.enabled) {
  //   return res.status(400).json({ success: false, message: "Vinted relisting is temporarily disabled. Please try again later." });
  // }
  let sql = 'SELECT u.email, u.sCusId, u.relistingCount, u.isTester, s.subscriptionId, s.subscriptionType, s.status FROM users u ' + 
            'LEFT JOIN subscriptions s ON (u.id=s.userId) WHERE u.id=?; ' + 
            'SELECT * FROM relisting_settings WHERE userId=? AND market=? AND country=?';
  pool.query(sql, [userId, userId, market, country], async (err, results) => {
    if (err) throw err;
    if (results[0].length === 0) return res.status(400).json({ success: false, message: Strings.userNotFound })
    let isAbletoRelisting = results[0].findIndex(r => [...RELISTING_ALLOWED_PLANS, SUBSCRIBE_TYPES.automation].includes(r.subscriptionType) && r.status===SUBSCRIBE_STATUS.active) !== -1;
    let { relistingCount, isTester, email, sCusId } = results[0][0];
    if (relistingCount === 0 && isTester ) {
      relistingCount = 20;
    }
    if (relistingCount === 0 && isAbletoRelisting ) {
      let totalRelistingCount = 0;
      const subscriptions = results[0].filter(r => r.status == SUBSCRIBE_STATUS.active);
      totalRelistingCount = subscriptions?.map(s => s.subscriptionType).reduce((preVal, curSubscriptionType) => {
        let totalCount = preVal + utils.getCLRelistingCount(curSubscriptionType);
        if (totalCount > 20) {
            totalCount = 20;
        }
        return totalCount;
      }, 0);
      relistingCount = totalRelistingCount;
    }
    if (email === 'mkdelacey@gmail.com') { // Won free service competition so allow relisting
      isAbletoRelisting = true;
      relistingCount = 20;
    }
    if (!isAbletoRelisting && !isTester && setting.enabled) {
      const isInTrial = await utils.isInRelistingTrial(sCusId);
      if (!isInTrial) {
        return res.status(400).json({ success: false, message: Strings.subscribeRecommend })
      } else {
        relistingCount = 10;
      }
    }

    let dailyLimit = relistingCount;
    if (market == MARKETS.mercari || market == MARKETS.etsy) {
      dailyLimit = Math.min(dailyLimit, 10);
    }
    let queryParams;
    if (results[1].length > 0) {
      sql = 'UPDATE relisting_settings SET enabled=?, maxAge=?, relistType=?, relistStartHour=?, duration=?, skipItemsOnSale=?, dailyLimit=?, skipItemsWithLikes=? WHERE id=?'
      queryParams = [
        setting.enabled, 
        setting.maxAge ?? results[1][0].maxAge, 
        setting.relistType ?? results[1][0].relistType, 
        setting?.relistStartHour ?? null, 
        setting?.duration ?? 3, 
        setting?.skipItemsOnSale ?? 0, 
        setting?.dailyLimit ?? dailyLimit, 
        setting?.skipItemsWithLikes ?? 0, 
        results[1][0].id
      ];
    } else {
      sql = 'INSERT INTO relisting_settings (userId, market, country, enabled, maxAge, relistType, relistStartHour, duration, skipItemsOnSale, dailyLimit, skipItemsWithLikes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?); UPDATE users SET relistingCount=? WHERE id=?'
      queryParams = [
        userId, 
        market, 
        country, 
        setting.enabled, 
        setting.maxAge ?? 15, 
        "relist", 
        setting?.relistStartHour ?? null, 
        setting?.duration ?? 3, 
        setting?.skipItemsOnSale ?? 0, 
        setting?.dailyLimit ?? dailyLimit, 
        setting?.skipItemsWithLikes ?? 0, 
        relistingCount, 
        userId
      ];
    }
    pool.query(sql, queryParams, (err) => {
      if (err) throw err;
      return res.json({ success: true, data: setting });
    })
  });
}

exports.getRelistingSetting = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.query;
  const sql = 'SELECT id, market, country, enabled, maxAge, relistType, relistStartHour, skipItemsOnSale, dailyLimit, skipItemsWithLikes FROM relisting_settings WHERE userId=?';
  pool.query(sql, [userId], (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      return res.json({ success: true, data: [] });
    }
    return res.json({ success: true, data: results });
  });
}

exports.getRelistingLogs = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { 
    userId, 
    markets,
    mercariEnabled, 
    depopEnabled, 
    ebayEnabled, 
    grailedEnabled, 
    vintedEnabled, 
    etsyEnabled, 
    shopifyEnabled, 
    whatnotEnabled, 
    sortBy, 
    offset, 
    limit 
  } = req.query;
  if (!markets) {
    markets = [];
    if (mercariEnabled == 'true') {
      markets.push(MARKETS.mercari);
    }
    if (depopEnabled == 'true') {
      markets.push(MARKETS.depop);
    }
    if (ebayEnabled == 'true') {
      markets.push(MARKETS.ebay);
    }
    if (grailedEnabled == 'true') {
      markets.push(MARKETS.grailed);
    }
    // if (vintedEnabled == 'true') {
    //   markets.push(MARKETS_NOT_SUPPORT.vinted);
    // }
    if (etsyEnabled == 'true') {
      markets.push(MARKETS.etsy);
    }
    // if (shopifyEnabled == 'true') {
    //   markets.push(MARKETS_NOT_SUPPORT.shopify);
    // }
    if (whatnotEnabled == 'true') {
      markets.push(MARKETS.whatnot);
    }
  }
  
  if (markets.length === 0) {
    return res.json({ success: true, data: [] });
  }
  let orderBy = 'DESC'
  if (sortBy === 'relisted_asc') {
    orderBy = 'ASC';
  }
  const sql = 'SELECT * FROM relisting_logs WHERE userId=? AND market IN (?) ORDER BY createdAt ' + orderBy + ' LIMIT ? OFFSET ?; ' + 
              'SELECT COUNT(*) AS totalCount FROM relisting_logs WHERE userId=? AND market IN (?)';
  pool.query(sql, [userId, markets, parseInt(limit), parseInt(offset), userId, markets], (err, results) => {
    if (err) throw err;
    const data = results[0].map(result => ({
      ...result,
      itemId: result.error ? result.oldItemId : result.itemId
    }))
    return res.json({ success: true, data, totalCount: results[1][0]['totalCount'], offset: parseInt(offset), limit: parseInt(limit) });
  });
}

exports.getFutureRelistings = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'markets'])
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, markets } = req.query;
  let fetchRelistingProms = [];
  const emptyRelistings = _.zipObject(Object.keys(FUTURE_RELISTING_IN_DAYS), [[], [], []])
  if (markets.includes(MARKETS.mercari)) {
    fetchRelistingProms.push(mercariAPIs.getFutureRelistings(userId))
  } else {
    fetchRelistingProms.push(new Promise((res) => {
      return res(emptyRelistings)
    }))
  }

  if (markets.includes(MARKETS.depop)) {
    fetchRelistingProms.push(depopAPIs.getFutureRelistings(userId))
  } else {
    fetchRelistingProms.push(new Promise((res) => {
      return res(emptyRelistings)
    }))
  }

  if (markets.includes(MARKETS.grailed)) {
    fetchRelistingProms.push(grailedAPIs.getFutureRelistings(userId))
  } else {
    fetchRelistingProms.push(new Promise((res) => {
      return res(emptyRelistings)
    }))
  }

  if (markets.includes(MARKETS.ebay)) {
    fetchRelistingProms.push(ebayAPIs.getFutureRelistings(userId))
  } else {
    fetchRelistingProms.push(new Promise((res) => {
      return res(emptyRelistings)
    }))
  }

  if (markets.includes(MARKETS.etsy)) {
    fetchRelistingProms.push(etsyAPIs.getFutureRelistings(userId))
  } else {
    fetchRelistingProms.push(new Promise((res) => {
      return res(emptyRelistings)
    }))
  }
  if (markets.includes(MARKETS.whatnot)) {
    fetchRelistingProms.push(whatnotAPIs.getFutureRelistings(userId))
  } else {
    fetchRelistingProms.push(new Promise((res) => {
      return res(emptyRelistings)
    }))
  }
  const [mcrResult, dpResult, gdResult, ebResult, etResult, wnResult] = await Promise.allSettled(fetchRelistingProms);
  let mcrFutureRelistings = emptyRelistings;
  let dpFutureRelistings = emptyRelistings;
  let gdFutureRelistings = emptyRelistings;
  let ebFutureRelistings = emptyRelistings;
  let etFutureRelistings = emptyRelistings;
  let wnFutureRelistings = emptyRelistings;
  if (mcrResult.status === 'fulfilled') {
    mcrFutureRelistings = mcrResult.value;
  }
  if (dpResult.status === 'fulfilled') {
    dpFutureRelistings = dpResult.value;
  }
  if (gdResult.status === 'fulfilled') {
    gdFutureRelistings = gdResult.value;
  }
  if (ebResult.status === 'fulfilled') {
    ebFutureRelistings = ebResult.value;
  }
  if (etResult.status === 'fulfilled') {
    etFutureRelistings = etResult.value;
  }
  if (wnResult.status === 'fulfilled') {
    wnFutureRelistings = wnResult.value;
  }
  return res.json({ 
    success: true, 
    data: { 
      [MARKETS.mercari]: mcrFutureRelistings,
      [MARKETS.depop]: dpFutureRelistings,
      [MARKETS.grailed]: gdFutureRelistings,
      [MARKETS.ebay]: ebFutureRelistings,
      [MARKETS.etsy]: etFutureRelistings,
      [MARKETS.whatnot]: wnFutureRelistings
    } 
  })
}

exports.getS3PublicUrl = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['keys']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { keys } = req.query;
  const signedUrls = await Promise.all(keys.map((key) => new Promise(async (res) => 
    {
      const uri = await utils.getS3SignedUrl(key);
      res({ uri, key })
    })
  ));
  return res.json({ success: true, data: signedUrls });
}

exports.getTodaySales = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, curDate } = req.query;
  const currentDate = curDate ?? moment().format("YYYY-MM-DD");
  const sql = `SELECT id FROM inventory WHERE userId=? AND DATE(soldDate)='${currentDate}'`;
  pool.query(sql, [userId], (err, results) => {
    if (err) throw err;
    return res.json({ success: true, data: results });
  })
}

exports.getListedMarkets = async (req, res) => {
   try {
    const validateResp = await utils.validateRequestBody(req.query, ['userId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { userId } = req.query;
    const listedMarkets = [];

    // Loop over markets
    for (const market of Object.keys(MARKETS)) {
      // Loop over areas
      for (const area of SUPPORTED_AREAS) {
        const sql = `SELECT count(*) as count FROM ${market}_inventory WHERE userId=? AND area=?`;
        const [results] = await promisePool.query(sql, [userId, area]);

        if (results.length > 0 && results[0].count > 0) {
          listedMarkets.push(`${MARKETS[market]}_${area}`);
        }
      }
    }

    return res.json({ success: true, data: listedMarkets });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

exports.saveMarketInventory = async (userId, inventoryId, data, listedId, area, market, slug = null, importedAs = null) => {
  const jsonData = JSON.stringify(data)
  let sql = '';
  let queryParams = [];
  const lowerMarketName = market.toLowerCase()
  const isDepop = lowerMarketName === "depop"
  const isShopify = lowerMarketName === "shopify"
  sql = `SELECT * from ${lowerMarketName}_inventory WHERE inventoryId=? AND area=?`;
  queryParams=[inventoryId, area];
  await new Promise((res, rej) => {
    pool.query(sql, queryParams, async (err, result) => {
      if (err) rej(err);
      try {
        const bExist = result && result.length;
        const { category, color, size, condition } = await this.extractCategoryColorSizeConditions(market, area, data);
        if (bExist) {
          if( !isDepop && !isShopify ){
            sql = `UPDATE ${lowerMarketName}_inventory SET data=?, listedId=?, existing=1, categoryName=?, colorName=?, sizeName=?, conditionName=?, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?`;
            queryParams = [jsonData, listedId ?? result[0].listedId, category, color, size, condition, inventoryId, area ] ;
          } else {
            sql = `UPDATE ${lowerMarketName}_inventory SET data=?, listedId=?, ${lowerMarketName}Slug=?, existing=1, categoryName=?, colorName=?, sizeName=?, conditionName=?, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?`;
            queryParams = [jsonData, listedId ?? result[0].listedId, slug ?? result[0][`${lowerMarketName}Slug`], category, color, size, condition, inventoryId, area];
          }
        } else {
          sql = `INSERT INTO ${lowerMarketName}_inventory (inventoryId, userId, data, listedId, importedAs, existing, categoryName, colorName, sizeName, conditionName, area${isDepop || isShopify ? `, ${lowerMarketName}Slug`: ""}, updatedAt, updatedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${isDepop || isShopify ? ", ?" : ""}, NOW(), "user")`;
          queryParams = [ inventoryId, userId, jsonData, listedId ?? '', importedAs, listedId ? 1 : 0, category ?? '', color ?? '', size ?? '', condition ?? '', area];
          if(isDepop || isShopify) queryParams.push(slug ?? "")
        }

        await promisePool.query(sql, queryParams);
        return res()
      } catch (e){
        return rej(e.message);
      }
    });
  });
};

exports.savePoshmarkInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS.poshmark);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "savePoshmarkInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveMercariInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS.mercari);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveMercariInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveDepopInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, depopSlug, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS.depop, depopSlug);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveDepopInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveEbayInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { userId, inventoryId, data, listedId, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS.ebay);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveEbayInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveKidizenInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS_NOT_SUPPORT.kidizen);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveKidizenInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveGrailedInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS.grailed);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveGrailedInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveVintedInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS_NOT_SUPPORT.vinted);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveVintedInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveEtsyInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS.etsy);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveEtsyInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveShopifyInventory_api = async (req, res) => {
  try { 
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, shopifySlug, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS_NOT_SUPPORT.shopify, shopifySlug);
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveShopifyInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.saveWhatnotInventory_api = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId', 'data', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, inventoryId, data, listedId, area} = req.body;
    await this.saveMarketInventory(userId, inventoryId, data, listedId, area, MARKETS.whatnot)
    return res.json({ success: true });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "saveWhatnotInventory"});
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
  }
}

exports.loadMarketInventory = (inventoryId, market, area) => {
  return new Promise((res) => {
    const lwMarket = _.toLower(market);
    let sql = `SELECT * FROM ${lwMarket}_inventory WHERE inventoryId=? AND area=?`;
    pool.query(sql, [inventoryId, area], async (err, results) => {
      if (err) throw err;
      return res({ data: !!results[0]?.data ? results[0]?.data : "{}", market });
    });
  })
}

exports.loadMarketInventory_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['inventoryId', 'market', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { inventoryId, market, area } = req.query;
  const result = await this.loadMarketInventory(inventoryId, market, area);
  return res.json({ success: true, data: result.data, market: result.market });
}

exports.deleteMarketInventory = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'market']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { inventoryId, market } = req.body;
    const lwMarket = _.toLower(market);
    const sql = `DELETE FROM ${lwMarket}_inventory WHERE inventoryId=?`;
    pool.query(sql, [inventoryId], (err) => {
      if (err) throw err;
      return res.json({ success: true, data: { inventoryId } });
    });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.deleteInventoryAssetDir = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { inventoryId } = req.body;
  const invenDir = 'public/assets/inventory/' + inventoryId;
  if (await fs.exists(invenDir)) {
    fs.rm(invenDir,  { recursive: true, force: true, maxRetries: 3, retryDelay: 1000 }, (err) => {
      if (err) {
        return res.status(400).json({ success: false, message: err.message });
      }
      return res.json({ success: true });  
    }) 
  } else {
    return res.json({ success: true });
  }
}

exports.isSubscriber = async (req, res) => {
  const { userId, type } = req.query;
  try {
    return res.json({ success: true, data: { isSubscriber: await utils.isSubscriber(userId, type) } });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getIsSubscriberOrTrial = async (req, res) => {
  const { userId } = req.query;
  try {
    const isSubscriber = await utils.isSubscribedAnyPlan(userId, CROSSLISTING_ALLOWED_PLANS);
    const isTesterOrTrial = await utils.isTesterOrTrial(userId);
    return res.json({ success: true, data: { isSubscriber, isTesterOrTrial } });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.sendFCM = async (req, res) => {
  const { userId, title, body, collapseKey } = req.body;
  await utils.sendFCM(userId, title, body, collapseKey);
  return res.json({ success: true });
}

exports.updatePoshmarkItemId = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['oldId', 'newId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { oldId, newId } = req.body;
  const sql = 'UPDATE poshmark_inventory SET listedId=?, existing=1, updatedAt=NOW(), updatedBy="relist" WHERE listedId=?'
  pool.query(sql, [newId, oldId], (err) => {
    if(err) return res.status(400).json({ success: false });
    return res.json({ success: true });
  });
}

exports.updateMercariItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { data } = req.body;
  if (data?.length > 0) {
    const queryArr = [];
    const queryParams = [];
    data.forEach(d => {
      queryArr.push('UPDATE mercari_inventory SET listedId=?, existing=1 WHERE listedId=?')
      queryParams.push([d.newItemId, d.oldItemId]);
    })
    pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } else {
    return res.json({ success: true });
  }
}

exports.updateDepopItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { data } = req.body;
  if (data?.length > 0) {
    const queryArr = [];
    const queryParams = [];
    data.forEach(d => {
      queryArr.push('UPDATE depop_inventory SET listedId=?, depopSlug=?, existing=1 WHERE listedId=?')
      queryParams.push([`${d.newItemId}`, `${d.newItemSlug}`, `${d.oldItemId}`]);
    })
    pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } else {
    return res.json({ success: true });
  }
}

exports.updateEbayItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { data } = req.body;
  if (data?.length > 0) {
    const queryArr = [];
    const queryParams = [];
    data.forEach(d => {
      queryArr.push('UPDATE ebay_inventory SET listedId=?, existing=1 WHERE listedId=?')
      queryParams.push([d.newItemId, d.oldItemId]);
    })
    pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } else {
    return res.json({ success: true });
  }
}

exports.updateKidizenItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { data } = req.body;
  if (data?.length > 0) {
    const queryArr = [];
    const queryParams = [];
    data.forEach(d => {
      queryArr.push('UPDATE kidizen_inventory SET listedId=?, existing=1 WHERE listedId=?')
      queryParams.push([`${d.newItemId}`, `${d.oldItemId}`]);
    })
    pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } else {
    return res.json({ success: true });
  }
}

exports.updateGrailedItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { data } = req.body;
  if (data?.length > 0) {
    const queryArr = [];
    const queryParams = [];
    data.forEach(d => {
      queryArr.push('UPDATE grailed_inventory SET listedId=?, existing=1 WHERE listedId=?')
      queryParams.push([d.newItemId, d.oldItemId]);
    })
    pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } else {
    return res.json({ success: true });
  }
}

exports.updateVintedItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { data } = req.body;
  if (data?.length > 0) {
    const queryArr = [];
    const queryParams = [];
    data.forEach(d => {
      queryArr.push('UPDATE vinted_inventory SET listedId=?, existing=1 WHERE listedId=?')
      queryParams.push([d.newItemId, d.oldItemId]);
    })
    pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } else {
    return res.json({ success: true });
  }
}

exports.updateEtsyItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { data } = req.body;
  if (data?.length > 0) {
    const queryArr = [];
    const queryParams = [];
    data.forEach(d => {
      queryArr.push('UPDATE etsy_inventory SET listedId=?, existing=1 WHERE listedId=?')
      queryParams.push([d.newItemId, d.oldItemId]);
    })
    pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } else {
    return res.json({ success: true });
  }
}

exports.updateShopifyItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { data } = req.body;
  if (data?.length > 0) {
    const queryArr = [];
    const queryParams = [];
    data.forEach(d => {
      queryArr.push('UPDATE shopify_inventory SET listedId=?, shopifySlug=?, existing=1 WHERE listedId=?')
      queryParams.push([d.newItemId, d.newItemSlug, d.oldItemId]);
    })
    pool.query(_.join(queryArr, ';'), _.flatten(queryParams), (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } else {
    return res.json({ success: true });
  }
}

exports.getExistingItemIds = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['market', 'area', 'userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const {market, area, userId} = req.query;
  const lwMarket = _.toLower(market);
  if (!Object.keys(MARKETS).includes(lwMarket)) {
    return res.status(400).json({ success: false, message: Strings.invalidMarket })
  }
  let sql = `SELECT listedId FROM ${lwMarket}_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
  pool.query(sql, [area, userId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      return res.json({ success: true, data: [] });  
    }
    let itemIds =  _.compact(_.map(results, result => result.listedId));
    return res.json({ success: true, data: itemIds });  
  })
}

exports.getLatestUserAgent = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['platform']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp)
  }
  const { platform } = req.query;
  const latestIOSChromeUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const latestAndroidChromeUserAgent = "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.81 Mobile Safari/537.36"
  return res.json({ success: true, data: platform === 'ios' ? latestIOSChromeUserAgent : latestAndroidChromeUserAgent });
}

exports.getDepopUserAgent = async (req, res) => {
  const depopUserAgent = "Depop Android X 2.372 rv:17172335 (GM1910 - 9; * en_US)";
  return res.json({ success: true, data: depopUserAgent });
}

exports.getActiveMarketUserIds = async (req, res) => {
  // Get active poshmark accounts
  let sql = 
    'SELECT pa.pmUserId FROM poshmark_accounts pa LEFT JOIN subscriptions s ON (pa.userId=s.userId) WHERE pa.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
    'SELECT pa.pmUserId FROM poshmark_accounts pa LEFT JOIN users u ON (pa.userId=u.id) WHERE pa.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const pmQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  // Get active depop accounts
  sql = 
    'SELECT da.dpUserId FROM depop_accounts da LEFT JOIN subscriptions s ON (da.userId=s.userId) WHERE da.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
    'SELECT da.dpUserId FROM depop_accounts da LEFT JOIN users u ON (da.userId=u.id) WHERE da.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const dpQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  // Geta active etsy accounts
  sql = 'SELECT ea.etUserId FROM etsy_accounts ea LEFT JOIN subscriptions s ON (ea.userId=s.userId) WHERE ea.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
        'SELECT ea.etUserId FROM etsy_accounts ea LEFT JOIN users u ON (ea.userId=u.id) WHERE ea.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const etQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  // Get active shopify accounts
  sql = 'SELECT sa.shUserId FROM shopify_accounts sa LEFT JOIN subscriptions s ON (sa.userId=s.userId) WHERE sa.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
        'SELECT sa.shUserId FROM shopify_accounts sa LEFT JOIN users u ON (sa.userId=u.id) WHERE sa.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const saQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  // Get active whatnot accounts
  sql = 'SELECT wa.wnUserId FROM whatnot_accounts wa LEFT JOIN subscriptions s ON (wa.userId=s.userId) WHERE wa.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
        'SELECT wa.wnUserId FROM whatnot_accounts wa LEFT JOIN users u ON (wa.userId=u.id) WHERE wa.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const waQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  const [pmResults, dpResults, etResults, spResults, wnResults] = await Promise.all([pmQuery, dpQuery, etQuery, saQuery, waQuery]);
  const pmUserIds = _.uniqBy([...pmResults[0][0], ...pmResults[0][1]], 'pmUserId').map(acc => acc.pmUserId);
  const dpUserIds = _.uniqBy([...dpResults[0][0], ...dpResults[0][1]], 'dpUserId').map(acc => acc.dpUserId);
  const etUserIds = _.uniqBy([...etResults[0][0], ...etResults[0][1]], 'etUserId').map(acc => acc.etUserId);
  const spUserIds = _.uniqBy([...spResults[0][0], ...spResults[0][1]], 'shUserId').map(acc => acc.shUserId);
  const wnUserIds = _.uniqBy([...wnResults[0][0], ...wnResults[0][1]], 'wnUserId').map(acc => acc.wnUserId);

  return res.json({ success: true, data: { pmUserIds, dpUserIds, etUserIds, spUserIds, wnUserIds } })
}

exports.getShopifyAccountDetails = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['store', 'userId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { store, userId, area } = req.query;
  const shDomain = `${store}.myshopify.com`;
  let sql = 'SELECT * FROM shopify_accounts WHERE shDomain=?; SELECT id, shUserId FROM observers WHERE userId=?'
  const [[shAccounts, observers]] = await promisePool.query(sql, [shDomain, userId]);
  if (shAccounts.length === 0) {
    return res.status(400).json({ success: false, message: Strings.errRetry });
  }
  const { shUserId } = shAccounts[0];
  sql = 'UPDATE shopify_accounts SET userId=?, country=? WHERE shDomain=?; ' + 
        utils.getObserverQueryFromMarketId(observers[0]?.id, userId, observers[0]?.shUserId, shUserId, area.toLowerCase(), "shUserId", "shObservedAt")
  await promisePool.query(sql, [userId, area, shDomain]);
  return res.json({ success: true, data: shAccounts[0] })
}


exports.getCurrencyRate = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['areaFrom', 'areaTo']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { areaFrom, areaTo } = req.query;
  const baseCurrency = utils.getCurrencyCodeFromArea(areaFrom);
  const targetCurrency = utils.getCurrencyCodeFromArea(areaTo);
  let exchangRate;
  let sql = 'SELECT USD, CAD, GBP FROM currency_exchange_rate WHERE baseCurrency=?'
  pool.query(sql, [baseCurrency], (err, results) => {
    if (err) throw err;
    if(!results || results.length === 0) return res.json({ success: true, data: 1});
    exchangRate = results[0][targetCurrency] ;
    exchangRate = exchangRate?.toFixed(2) ?? 1;
    return res.json({ success: true, data: exchangRate});
  });
}

exports.getActiveMarketUserIds = async (req, res) => {
  // Get active poshmark accounts
  let sql = 
    'SELECT pa.pmUserId FROM poshmark_accounts pa LEFT JOIN subscriptions s ON (pa.userId=s.userId) WHERE pa.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
    'SELECT pa.pmUserId FROM poshmark_accounts pa LEFT JOIN users u ON (pa.userId=u.id) WHERE pa.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const pmQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  // Get active depop accounts
  sql = 
    'SELECT da.dpUserId FROM depop_accounts da LEFT JOIN subscriptions s ON (da.userId=s.userId) WHERE da.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
    'SELECT da.dpUserId FROM depop_accounts da LEFT JOIN users u ON (da.userId=u.id) WHERE da.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const dpQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  // Geta active etsy accounts
  sql = 'SELECT ea.etUserId FROM etsy_accounts ea LEFT JOIN subscriptions s ON (ea.userId=s.userId) WHERE ea.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
        'SELECT ea.etUserId FROM etsy_accounts ea LEFT JOIN users u ON (ea.userId=u.id) WHERE ea.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const etQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  // Get active shopify accounts
  sql = 'SELECT sa.shUserId FROM shopify_accounts sa LEFT JOIN subscriptions s ON (sa.userId=s.userId) WHERE sa.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
        'SELECT sa.shUserId FROM shopify_accounts sa LEFT JOIN users u ON (sa.userId=u.id) WHERE sa.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const saQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  // Get active whatnot accounts
  sql = 'SELECT wa.wnUserId FROM whatnot_accounts wa LEFT JOIN subscriptions s ON (wa.userId=s.userId) WHERE wa.isExpired=0 AND s.subscriptionType IN (?) AND s.status=?; ' + 
        'SELECT wa.wnUserId FROM whatnot_accounts wa LEFT JOIN users u ON (wa.userId=u.id) WHERE wa.isExpired=0 AND (u.isTrial=1 OR u.isTester=1)';
  const waQuery = promisePool.query(sql, [MAINTENANCE_ALLOWED_PLANS, SUBSCRIBE_STATUS.active]);

  const [pmResults, dpResults, etResults, spResults, wnResults] = await Promise.all([pmQuery, dpQuery, etQuery, saQuery, waQuery]);
  const pmUserIds = _.uniqBy([...pmResults[0][0], ...pmResults[0][1]], 'pmUserId').map(acc => acc.pmUserId);
  const dpUserIds = _.uniqBy([...dpResults[0][0], ...dpResults[0][1]], 'dpUserId').map(acc => acc.dpUserId);
  const etUserIds = _.uniqBy([...etResults[0][0], ...etResults[0][1]], 'etUserId').map(acc => acc.etUserId);
  const spUserIds = _.uniqBy([...spResults[0][0], ...spResults[0][1]], 'shUserId').map(acc => acc.shUserId);
  const wnUserIds = _.uniqBy([...wnResults[0][0], ...wnResults[0][1]], 'wnUserId').map(acc => `${acc.wnUserId}`);

  return res.json({ success: true, data: { pmUserIds, dpUserIds, etUserIds, spUserIds, wnUserIds } })
}

exports.getCurrencyConvertRates = async (req, res) => {
  let sql = 'SELECT CAD, GBP FROM currency_exchange_rate WHERE baseCurrency=?'
  pool.query(sql, ["USD"], (err, results) => {
    if (err) throw err;
    if(!results || results.length === 0) return res.json({ success: true, data: {toCAD: 1, toGBP: 1}});
    const toCAD = results[0]["CAD"]?.toFixed(2) ?? 1;
    const toGBP = results[0]["GBP"]?.toFixed(2) ?? 1;
    return res.json({ success: true, data: {toCAD, toGBP}});
  });
}

exports.getMgInfos = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId } = req.query;
  let sql, queryParams;
  sql = 'SELECT u.mgUsedCount, u.mgTotalCount, m.defaultTone, m.defaultLength, m.defaultCountry, m.defaultHashTag, m.defaultSignature FROM users u LEFT JOIN magiscriptor_info m ON (u.id=m.userId) WHERE u.id=?;'
  queryParams = [userId]; 
  pool.query(sql, queryParams, (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      return rej(new Error(Strings.userNotFound + `user id: ${userId}`));
    }
    // console.log("Remained Credits:", results);
    // const { mgUsedCount, mgTotalCount} = results[0];
    // const remainedCredits = mgTotalCount - mgUsedCount;
    return res.json({ success: true, data: results[0] });
  });
}

exports.getTones = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId } = req.query;
  let sql, queryParams;

  sql = 'SELECT tones FROM magiscriptor_info WHERE userId=?'
  pool.query(sql, [userId], (err, results) => {
    if (err) throw err;
    // console.log("GetTones Result:", results);
    if(!results || results.length === 0) return res.json({ success: true, data: []});
    const { tones } = results[0];
    const arrTones = tones ? JSON.parse(tones) : [];
    return res.json({ success: true, data: arrTones});
  });
}

exports.saveTone = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'tone']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId, tone } = req.body;
  let sql, queryParams;

  const { tones } = await new Promise((resolve) => {
    const sql = 'SELECT tones FROM magiscriptor_info WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(!results || results.length === 0) return resolve({});
      resolve(results[0]);
    });
  });
  // console.log("tones:", tones);
  let arrTones = !!tones ? JSON.parse(tones) : [];
  arrTones.push(tone);
  arrTones = _.uniq(_.compact(arrTones)); 

  // insert/update magiscriptor_info
  sql = 'INSERT INTO magiscriptor_info (userId, tones) VALUES (?, ?) ON DUPLICATE KEY UPDATE tones=?';
  pool.query(sql, [userId, JSON.stringify(arrTones), JSON.stringify(arrTones)], (err, result) => {
    if (err) throw err;
    return res.json({ success: true, data: arrTones});
  });
}

exports.updateTone = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'toneToRemove']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId, toneToRemove } = req.body;
  let sql, queryParams;

  const { tones } = await new Promise((resolve) => {
    const sql = 'SELECT tones FROM magiscriptor_info WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(!results || results.length === 0) return resolve({});
      resolve(results[0]);
    });
  });
  // console.log("tones:", tones);
  let arrTones = !!tones ? JSON.parse(tones) : [];
  arrTones = arrTones.filter(item => item !== toneToRemove);
  arrTones = _.uniq(_.compact(arrTones)); 

  // insert/update magiscriptor_info
  sql = 'INSERT INTO magiscriptor_info (userId, tones) VALUES (?, ?) ON DUPLICATE KEY UPDATE tones=?';
  pool.query(sql, [userId, JSON.stringify(arrTones), JSON.stringify(arrTones)], (err, result) => {
    if (err) throw err;
    return res.json({ success: true, data: arrTones});
  });
}

exports.getSignatures = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId } = req.query;
  let sql, queryParams;

  sql = 'SELECT signatures FROM magiscriptor_info WHERE userId=?'
  pool.query(sql, [userId], (err, results) => {
    if (err) throw err;
    if(!results || results.length === 0) return res.json({ success: true, data: []});
    const { signatures } = results[0];
    const arrSignatures = signatures ? JSON.parse(signatures) : [];
    return res.json({ success: true, data: arrSignatures});
  });
}

exports.saveSignature = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'signature']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId, signature } = req.body;
  let sql, queryParams;

  const { signatures } = await new Promise((resolve) => {
    const sql = 'SELECT signatures FROM magiscriptor_info WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(!results || results.length === 0) return resolve({});
      resolve(results[0]);
    });
  });
  // console.log("signatures:", signatures);
  let arrSignatures = !!signatures ? JSON.parse(signatures) : [];
  arrSignatures.push(signature);
  arrSignatures = _.uniq(_.compact(arrSignatures)); 

  // insert/update magiscriptor_info
  sql = 'INSERT INTO magiscriptor_info (userId, signatures) VALUES (?, ?) ON DUPLICATE KEY UPDATE signatures=?';
  pool.query(sql, [userId, JSON.stringify(arrSignatures), JSON.stringify(arrSignatures)], (err, result) => {
    if (err) throw err;
    return res.json({ success: true, data: arrSignatures});
  });
}

exports.updateSignature = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'signatureToRemove']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId, signatureToRemove } = req.body;
  let sql, queryParams;

  const { signatures } = await new Promise((resolve) => {
    const sql = 'SELECT signatures FROM magiscriptor_info WHERE userId=?'
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(!results || results.length === 0) return resolve({});
      resolve(results[0]);
    });
  });
  // console.log("signatures:", signatures);
  let arrSignatures = !!signatures ? JSON.parse(signatures) : [];
  arrSignatures = arrSignatures.filter(item => item !== signatureToRemove);
  arrSignatures = _.uniq(_.compact(arrSignatures)); 

  // insert/update magiscriptor_info
  sql = 'INSERT INTO magiscriptor_info (userId, signatures) VALUES (?, ?) ON DUPLICATE KEY UPDATE signatures=?';
  pool.query(sql, [userId, JSON.stringify(arrSignatures), JSON.stringify(arrSignatures)], (err, result) => {
    if (err) throw err;
    return res.json({ success: true, data: arrSignatures});
  });
}

exports.setMgThumbs = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'mgLogId', 'thumbs']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId, mgLogId, thumbs } = req.body;
  let sql, queryParams;

  // insert/update magiscriptor_info
  sql = 'INSERT INTO magiscriptor_status (mgLogId, userId, thumbs) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE thumbs=?';
  pool.query(sql, [mgLogId, userId, thumbs, thumbs], (err, result) => {
    if (err) throw err;
    return res.json({ success: true, data: thumbs});
  });
}

exports.generateMagiscription = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'keywords']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  let { userId, features, tone, keywords, hashTagInclude, length, country, signature } = req.body;
  if( tone === null ){
    tone = "Professional";
  }
  if( hashTagInclude === null || hashTagInclude === 1 ){
    hashTagInclude = true;
  } else if( hashTagInclude === 0){
    hashTagInclude =  false;
  }
  if( length === null ){
    length = 150;
  }
  if( country === null ){
    country = "us";
  }
  if( signature === null ){
    signature = ""
  }
  
  let sql, queryParams;
  
  // check Magiscription daily limit
  const isAvailable = await utils.isAvailableToMagiscript(userId);
  if (!isAvailable) {
    return res.status(400).json({ success: false, message: Strings.mgDailyLimit });
  }

  const encoded_keywords = encodeURIComponent(keywords);
  try{
    let resp;
    let url = `https://rewriter.depin.info/v1/descriptions/generate`;
    let headers = {
      'Content-Type': 'application/json',
      'X-API-Key': process.env.MAGISCRIPTOR_KEY
    }
    let params = {
      product_name: encoded_keywords,
      tone: tone,
      max_words: length,
      language: country,
      include_hashtags: hashTagInclude
    };
    resp = await axios.post(url, params, { headers })
    resp = resp.data;
    let { description, title, hashtags } = resp;
    if(!description){
      return res.status(400).json({ success: false, message: Strings.mgGenFailed });
    }

    // insert into magiscriptor_logs
    sql = 'INSERT INTO magiscriptor_logs (userId, keywords, tone, includeHashTag, country, signature, title, description, hashTags) VALUES ' + 
          '(?, ?, ?, ?, ?, ?, ?, ?, ?)';
    queryParams = [userId, keywords, tone, hashTagInclude? 1 : 0, country, signature, title, description, hashtags];
    pool.query(sql, queryParams, (err, result) => {
      if (err) throw err;
      const mgLogId = result.insertId;
      // update mgUsedCount
      sql = 'UPDATE users SET mgUsedCount = mgUsedCount + 1 WHERE id=?;'
      sql += 'SELECT mgUsedCount, mgTotalCount FROM users WHERE id=?;'
      sql += 'INSERT INTO magiscriptor_status (userId, mgLogId) VALUES (?, ?);'
      sql += 'INSERT INTO magiscriptor_info (userId, defaultTone, defaultLength, defaultCountry, defaultHashTag, defaultSignature) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE defaultTone=?, defaultLength=?, defaultCountry=?, defaultHashTag=?, defaultSignature=?';
      queryParams = [userId, userId, userId, mgLogId,
        userId, tone, length, country, hashTagInclude ? 1 : 0, signature, tone, length, country, hashTagInclude ? 1 : 0, signature 
      ];
      pool.query(sql, queryParams, (err, results) => {
        if (err) throw err;
        if (results[1].length === 0) {
          return rej(new Error(Strings.userNotFound + `user id: ${userId}`));
        }
        const { mgUsedCount, mgTotalCount} = results[1][0];
        const remainedCredits = mgTotalCount - mgUsedCount;
        return res.json({ success: true, data: { description, title, hashtags }, credits: remainedCredits, mgLogId });
      });
    });
  } catch(e) {
    console.log(e.response?.data?.message ?? e.message, { method: 'getMagiscription', keywords });
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
  }
}

exports.getMagiscriptions = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, offset, limit} = req.query;
  offset = parseInt(offset);
  limit = parseInt(limit);
  const sql = "SELECT id, keywords, tone, title, description, hashTags, createdAt FROM magiscriptor_logs WHERE userId=? ORDER BY createdAt DESC LIMIT ? OFFSET ?; SELECT COUNT(*) AS totalCount FROM magiscriptor_logs WHERE userId=?";
  pool.query(sql, [userId, limit, offset, userId], (err, results) => {
    if (err) throw err;
    if (results[0].length === 0) {
      return res.json({ success: true, data: [], offset, limit, totalCount: 0 });
    }

    return res.json({ success: true, data: results[0], offset, limit, totalCount: results[1][0]['totalCount'] });
  });
}

exports.extendTrial =  (req, res) => {
  let sql = 'SELECT id AS userId FROM users WHERE isTrial=0';
  pool.query(sql, async(err, results) => {
    if (err) throw err;
    if (results.length === 0) return;
    let index = 0;
    let userIds=[];
    // console.log("results:", results);
    while(index < results.length) {
      const { userId } = results[index];
      // console.log("id:", userId);
      const isCLSubscriber = await utils.isSubscriber(userId, SUBSCRIBE_TYPES.crosslisting);
      // console.log("id subscribe:", isCLSubscriber);
      if(!isCLSubscriber){
        userIds.push(userId)
      }
      index ++;
    }
    sql = "UPDATE users SET usedCount=0, totalCount=500, isTrial=1, relistingTrialEnded=0, createdAt=TIMESTAMP('2023-08-11') WHERE id IN (?)";
    pool.query(sql, [userIds], (err) =>{
      if(err) throw err;
      return res.json({ success: true, data: "extend finished" });
    });
  });
}

exports.getServerUserCount = (req, res) => {
  const sql = 'SELECT COUNT(*) FROM users';
  pool.query(sql, (err, results) => {
    if (err) throw err;
    return res.json({ success: true, data: { userCount: results[0]['COUNT(*)'] } })
  })
}

exports.updateStripeCustomerId = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['sCusId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, email, sCusId } = req.body;
  let sql;
  let queryParams;
  if (userId) {
    sql = 'UPDATE users SET sCusId=? WHERE id=?'
    queryParams = [sCusId, userId]
  } else if (email) {
    sql = 'UPDATE users SET sCusId=? WHERE email=?'
    queryParams = [sCusId, email]
  }
  pool.query(sql, queryParams, (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
}

exports.addPublishLog = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'inventoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, inventoryId, title, s3Key, targetMarkets } = req.body;
  let sql = 'SELECT * FROM publish_logs WHERE inventoryId=?; SELECT photos, thumbnails FROM inventory WHERE id=?'
  pool.query(sql, [inventoryId, inventoryId], (err, results) => {
    if (err) throw err;
    sql = 'UPDATE inventory SET isPublishing=? WHERE id=?;'
    let queryParams = [1, inventoryId];
    if (results[0].length === 0) {
      if (!s3Key && results[1].length > 0) {
        const photos = _.uniq(_.compact(_.split(results[1][0].photos, ',')));
        const thumbnails = _.uniq(_.compact(_.split(results[1][0].thumbnails, ',')));
        s3Key = thumbnails[0] ?? photos[0];
      }
      sql += 'INSERT INTO publish_logs (userId, inventoryId, title, imgKey, isPublishing, targetMarkets, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)' 
      queryParams = [...queryParams, userId, inventoryId, title, s3Key, 1, JSON.stringify(targetMarkets), Math.floor(Date.now() / 1000)];
    } else {
      const newTargetMarkets = _.uniq([...JSON.parse(results[0][0].targetMarkets), ...targetMarkets]);
      sql += 'UPDATE publish_logs SET isPublishing=1, targetMarkets=?, failedMarkets=NULL, createdAt=?, finishedAt=NULL WHERE inventoryId=?'
      queryParams = [...queryParams, JSON.stringify(newTargetMarkets), Math.floor(Date.now() / 1000), inventoryId];
    }
    pool.query(sql, queryParams, (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  });
}

exports.getPublishLogs = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'filterValue', 'sortValue']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, offset, limit, filterValue, sortValue, searchValue, inventoryId } = req.query;
  offset = parseInt(offset);
  limit = parseInt(limit);
  let searchQuery = searchValue?.length > 0 ? " AND title LIKE ? " : "";
  let filterByItemId = inventoryId?.length > 0 ? " AND inventoryId = ? " : "";
  let sql;
  if (filterValue === 'all') {
    sql = `SELECT * FROM publish_logs WHERE userId=? ${searchQuery} ${filterByItemId} ORDER BY createdAt ${sortValue} LIMIT ? OFFSET ?; SELECT COUNT(*) AS totalCount FROM publish_logs WHERE userId=? ${searchQuery}  ${filterByItemId}`;
  } else if (filterValue === 'in_progress') {
    sql = `SELECT * FROM publish_logs WHERE userId=? AND isPublishing=1 ${searchQuery} ${filterByItemId} ORDER BY createdAt ${sortValue} LIMIT ? OFFSET ?; SELECT COUNT(*) AS totalCount FROM publish_logs WHERE userId=? AND isPublishing=1 ${searchQuery}  ${filterByItemId}`;
  } else if (filterValue === 'finished') {
    sql = `SELECT * FROM publish_logs WHERE userId=? AND isPublishing=0 ${searchQuery} ${filterByItemId} ORDER BY finishedAt ${sortValue} LIMIT ? OFFSET ?; SELECT COUNT(*) AS totalCount FROM publish_logs WHERE userId=? AND isPublishing=0 ${searchQuery}  ${filterByItemId}`;
  } else if (filterValue === 'failed') {
    sql = `SELECT * FROM publish_logs WHERE userId=? AND isPublishing=0 ${searchQuery} ${filterByItemId} AND failedMarkets <> '[]' ORDER BY finishedAt ${sortValue} LIMIT ? OFFSET ?; SELECT COUNT(*) AS totalCount FROM publish_logs WHERE userId=? AND isPublishing=0 AND failedMarkets <> '[]' ${searchQuery}  ${filterByItemId}`;
  }
  // const sql = 'SELECT * FROM publish_logs WHERE userId=? LIMIT ? OFFSET ?; SELECT COUNT(*) AS totalCount FROM publish_logs WHERE userId=?';
  let params = [userId, limit, offset, userId];
  if ( searchValue?.length > 0 && inventoryId?.length > 0) {
    params = [userId, `%${searchValue}%`, inventoryId, limit, offset, userId, `%${searchValue}%`, inventoryId];
  } else if (searchValue?.length > 0) {
    params = [userId, `%${searchValue}%`, limit, offset, userId, `%${searchValue}%`];
  } else if (inventoryId?.length > 0) {
    params = [userId, inventoryId, limit, offset, userId, inventoryId];
  }
  pool.query(sql, params, async (err, results) => {
    if (err) throw err;
    if (results[0].length === 0) {
      return res.json({ success: true, data: [], offset, limit, totalCount: 0 });
    }
    const data = await Promise.all(results[0].map(result => {
      return new Promise(async (res) => {
        const { targetMarkets, successMarkets, failedMarkets } = result;
        result['targetMarkets'] = targetMarkets ? JSON.parse(targetMarkets) : [];
        result['successMarkets'] = successMarkets ? JSON.parse(successMarkets) : [];
        result['failedMarkets'] = failedMarkets ? _.uniqBy(JSON.parse(failedMarkets), 'market') : [];
        result['imgUrl'] = await utils.getS3SignedUrl(result.imgKey.startsWith("prod/") ? process.env.SERVER_ID + '/' + result.imgKey : result.imgKey);
        res(result);
      })
    }));
    return res.json({ success: true, data, offset, limit, totalCount: results[1][0]['totalCount'] });
  })
}

exports.updatePublishLog = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { inventoryId, targetMarkets, successMarkets, failedMarkets } = req.body;
  if (!successMarkets) {
    successMarkets = [];
  }
  if (!failedMarkets) {
    failedMarkets = [];
  }
  let sql = 'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?'
  const [results] = await promisePool.query(sql, [inventoryId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: "Cannot find the inventory." });
  let { listedMarkets, incompleteMarkets } = results[0];
  listedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
  incompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
  listedMarkets = _.uniq([...listedMarkets, ...successMarkets]);
  incompleteMarkets = _.uniq([...incompleteMarkets, ..._.map(failedMarkets, m => m.market)]);
  incompleteMarkets = _.filter(incompleteMarkets, m => !_.includes(listedMarkets, m));
  let status = LISTING_STATUS.draft;
  if (listedMarkets.length > 0) {
    status = LISTING_STATUS.active;
  }

  sql = 'UPDATE inventory SET isPublishing=0, status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?; ' + 
        'UPDATE publish_logs SET isPublishing=0, targetMarkets=?, successMarkets=?, failedMarkets=?, finishedAt=? WHERE inventoryId=?'
  await promisePool.query(sql, [status, JSON.stringify(listedMarkets), JSON.stringify(incompleteMarkets), inventoryId, 
                                JSON.stringify(targetMarkets), JSON.stringify(_.uniq(successMarkets)), JSON.stringify(failedMarkets), 
                                Math.floor(Date.now() / 1000), inventoryId]);
  this.addCategorySizeMappings(inventoryId);
  return res.json({ success: true });
}

exports.fillProxyRackPorts = (req, res) => {
  let sql = 'DELETE FROM proxyrack_ports WHERE 1'
  pool.query(sql, (err) => {
    if (err) throw err;
    let portNum = parseInt(process.env.PROXY_START_PORT);
    const lastPortNum = parseInt(process.env.PROXY_END_PORT);
    const queryArr = [];
    const queryParams = [];
    while(portNum <= lastPortNum) {
      queryArr.push('INSERT INTO proxyrack_ports (proxyPort) VALUES (?)')
      queryParams.push(portNum);
      portNum ++;
    }
    pool.query(_.join(queryArr, ';'), queryParams, (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  })
}

exports.getTopCategories = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.query;

  let sql = ""
  const queryParams = []

  Object.values(MARKETS).forEach((market) => {
    sql += `SELECT data FROM ${market.toLowerCase()}_inventory WHERE userId=?;`
    queryParams.push(userId)
  })

  pool.query(sql, queryParams, (err, results) => {
    if(err) throw err
    if(results.length === 0) return res.json({success: true, data: {}})
    const topCategories = {}
    results.forEach(((result) => {
      result.forEach((r) => {
        if(r.data){
          const jsonData = JSON.parse(r.data)
          const category = jsonData?.categories?.category
          if(category){
            if(topCategories[category]){
              topCategories[category]++
            } else {
              topCategories[category] = 1
            }
          }
        }
      })
    }))
    return res.json({success: true, data: Object.fromEntries(_.take(Object.entries(topCategories), 10))})
  })
}

exports.getDepopRefresherOptions = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.query;

  const sql = "SELECT refresherEnabled, refresherSpeed, country from depop_accounts WHERE userId=?;"

  pool.query(sql, [userId], (err, results) => {
    if(err) throw err
    if(results.length === 0) return res.status(400).json({success: false, message: "No depop account found"})
    return res.json({success: true, data: results})
  })
}

exports.saveDepopRefresherOptions = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'refreshersEnabled', 'refreshersSpeed']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  return res.status(400).json({ success: false, message: "Depop refresher is temporarily disabled. Please try again later." })
  const { userId, refreshersEnabled, refreshersSpeed } = req.body;
  try {
    Object.keys(refreshersEnabled).forEach((area) => {
      if(!SUPPORTED_AREAS.includes(area)) throw new Error()
    })
    
    Object.entries(refreshersSpeed).forEach(([area, speed]) => {
      if(!SUPPORTED_AREAS.includes(area)) throw new Error()
      if(!["slow", "medium", "fast"].includes(speed)) throw new Error()
    })
  } catch (e) {
    return res.status(400).json({success: false, message: "Incorrect params"})
  }
  let sql = ""
  const params = []
  SUPPORTED_AREAS.forEach((area) => {
    sql += "UPDATE depop_accounts SET refresherEnabled=?, refresherSpeed=? WHERE (userId=? AND country=?);"
    params.push(!!refreshersEnabled[area] ? 1 : 0)
    params.push(refreshersSpeed[area] ?? "slow")
    params.push(userId)
    params.push(area)
  })

  pool.query(sql, params, (err) => {
    if(err) throw err
    return res.json({success: true})
  })
}

exports.updateReferralCode = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['referralCode']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, email, referralCode } = req.body;
  if (!userId && !email) {
    return res.status(400).json({ success: false, message: "User Id or email is required." })
  }
  let sql;
  let queryParams = [];
  if (userId) {
    sql = 'UPDATE users SET referralCode=? WHERE id=?'
    queryParams = [referralCode, userId];
  } else if (email) {
    sql = 'UPDATE users SET referralCode=? WHERE email=?'
    queryParams = [referralCode, email];
  }
  pool.query(sql, queryParams, (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
}

exports.addAffLinkClicks = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'referralCode']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, referralCode } = req.body;
  const sql = 'UPDATE users SET affLinkClicks=affLinkClicks+1 WHERE id=? AND referralCode=?'
  pool.query(sql, [userId, referralCode], (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
}

exports.getErrorItems = async (req, res) => {
    const validateResp  = await utils.validateRequestBody(req.query, ['userId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId } = req.query;
    const sql = `SELECT b.*, a.targetMarkets, a.failedMarkets FROM publish_logs a
                INNER JOIN inventory b ON a.inventoryId = b.id
                WHERE a.userId=? AND a.failedMarkets IS NOT NULL AND a.failedMarkets <> '[]'
                ORDER BY createdAt DESC LIMIT 6;`;
    pool.query(sql, [userId], async (err, results) => {
        if (err) throw err;
        const newData = [];
        for (const item of results) {
          const { tags } = item;
          const photos = _.uniq(_.compact(_.split(item.photos, ',')));
          const thumbnails = _.uniq(_.compact(_.split(item.thumbnails, ',')));
          let thumb_existence = false;
          if (thumbnails?.[0]) {
            thumb_existence = await utils.checkFileExistence(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + thumbnails?.[0]);
          }
          const thumbnailUrl = thumb_existence ? await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + thumbnails?.[0]) : await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + photos[0]);
          let arrListedMarkets = item.listedMarkets ? JSON.parse(item.listedMarkets) : [];
          arrListedMarkets = arrListedMarkets.filter(m => !m.includes('Kidizen'));
          const listedMarkets = JSON.stringify(arrListedMarkets);
          newData.push({ ...item, listedMarkets, photos, thumbnails, tags: _.split(tags, ','), thumbnailUrl});
        }
        return res.json({ success: true, data: newData});
    });
}

exports.getSalesAnalytics = async (req, res) => {
    const validateResp  = await utils.validateRequestBody(req.query, ['userId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, curDate } = req.query;
    const currentDate = curDate ?? moment().format("YYYY-MM-DD");
    try {
        const sql = `SELECT platform, country,
                (SELECT COUNT(*) FROM inventory WHERE userId=? AND status='active' AND LOWER(listedMarkets) LIKE CONCAT('%', LOWER(tblConnectedMarkets.platform), '_', LOWER(tblConnectedMarkets.country) ,'%')) as listedItems
                FROM (
                    SELECT 'Poshmark' as platform, LOWER(area COLLATE utf8mb4_general_ci) as country FROM poshmark_accounts WHERE userId=?
                    UNION ALL SELECT 'Mercari' as platform, 'us' as country FROM mercari_accounts WHERE userId=?
                    UNION ALL SELECT 'Depop' as platform, LOWER(country) COLLATE utf8mb4_general_ci as country FROM depop_accounts WHERE userId=?
                    UNION ALL SELECT 'Ebay' as platform, (CASE WHEN siteId = 0 THEN 'us' WHEN siteId = 2 THEN 'ca' WHEN siteId = 3 THEN 'gb' ELSE 'us' END) as country FROM ebay_accounts WHERE userId=?
                    UNION ALL SELECT 'Grailed' as platform, LOWER(country) COLLATE utf8mb4_general_ci as country FROM grailed_accounts WHERE userId=?
                    UNION ALL SELECT 'Vinted' as platform, LOWER(country) COLLATE utf8mb4_general_ci as country FROM vinted_accounts WHERE userId=?
                    UNION ALL SELECT 'Etsy' as platform, LOWER(country) COLLATE utf8mb4_general_ci as country FROM etsy_accounts WHERE userId=?
                    UNION ALL SELECT 'Shopify' as platform, LOWER(country) COLLATE utf8mb4_general_ci as country FROM shopify_accounts WHERE userId=?
                    UNION ALL SELECT 'Whatnot' as platform, LOWER(country) COLLATE utf8mb4_general_ci as country FROM whatnot_accounts WHERE userId=?
                ) as tblConnectedMarkets;
                
                SELECT b.salesMonth, IFNULL(a.monthlySales, 0) as monthlySales, b.salesYear, b.salesMonthNum  
                FROM
                (SELECT DATE_FORMAT(soldDate, '%M') as salesMonth,
                    SUM(soldPrice) as monthlySales,
                    YEAR(soldDate) as salesYear, MONTH(soldDate) as salesMonthNum
                FROM inventory 
                WHERE userId=? AND status='sold' AND soldPlatform IS NOT NULL AND soldDate >= DATE_SUB('${currentDate}', INTERVAL 6 MONTH)
                GROUP BY YEAR(soldDate), MONTH(soldDate), DATE_FORMAT(soldDate, '%M')
                ORDER BY YEAR(soldDate) ASC, MONTH(soldDate) ASC) as a
                RIGHT JOIN 
                (SELECT DISTINCT m.salesMonth, m.month as salesMonthNum, m.year as salesYear
                FROM (
                    SELECT MONTH('${currentDate}') AS month, YEAR('${currentDate}') AS year, DATE_FORMAT('${currentDate}', '%M') as salesMonth
                    UNION SELECT MONTH(DATE_SUB('${currentDate}', INTERVAL 1 MONTH)), YEAR(DATE_SUB('${currentDate}', INTERVAL 1 MONTH)),  DATE_FORMAT(DATE_SUB('${currentDate}', INTERVAL 1 MONTH), '%M')
                    UNION SELECT MONTH(DATE_SUB('${currentDate}', INTERVAL 2 MONTH)), YEAR(DATE_SUB('${currentDate}', INTERVAL 2 MONTH)),  DATE_FORMAT(DATE_SUB('${currentDate}', INTERVAL 2 MONTH), '%M') 
                    UNION SELECT MONTH(DATE_SUB('${currentDate}', INTERVAL 3 MONTH)), YEAR(DATE_SUB('${currentDate}', INTERVAL 3 MONTH)),  DATE_FORMAT(DATE_SUB('${currentDate}', INTERVAL 3 MONTH), '%M')
                    UNION SELECT MONTH(DATE_SUB('${currentDate}', INTERVAL 4 MONTH)), YEAR(DATE_SUB('${currentDate}', INTERVAL 4 MONTH)),  DATE_FORMAT(DATE_SUB('${currentDate}', INTERVAL 4 MONTH), '%M')
                    UNION SELECT MONTH(DATE_SUB('${currentDate}', INTERVAL 5 MONTH)), YEAR(DATE_SUB('${currentDate}', INTERVAL 5 MONTH)),  DATE_FORMAT(DATE_SUB('${currentDate}', INTERVAL 5 MONTH), '%M')
                ) AS m) as b
                ON a.salesMonthNum = b.salesMonthNum AND a.salesYear = b.salesYear
                ORDER BY b.salesYear ASC, b.salesMonthNum ASC;
                
                SELECT * FROM inventory WHERE userId=? AND status='sold' ORDER BY soldDate DESC LIMIT 6;`;
        pool.query(sql, Array(sql.split("userId").length - 1).fill(userId), async (err, results) => {
            if (err) throw err;
            const newData = [];
            for (const item of results[2]) {
              const { tags } = item;
              const photos = _.uniq(_.compact(_.split(item.photos, ',')));
              const thumbnails = _.uniq(_.compact(_.split(item.thumbnails, ',')));
              let thumb_existence = false;
              if (thumbnails?.[0]) {
                thumb_existence = await utils.checkFileExistence(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + thumbnails?.[0]);
              }
              const thumbnailUrl = thumb_existence ? await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + thumbnails?.[0]) : await utils.getS3SignedUrl(process.env.SERVER_ID + '/prod/inventory/' + item.id + '/' + photos[0]);
              let arrListedMarkets = item.listedMarkets ? JSON.parse(item.listedMarkets) : [];
              arrListedMarkets = arrListedMarkets.filter(m => !m.includes('Kidizen'));
              const listedMarkets = JSON.stringify(arrListedMarkets);
              newData.push({ ...item, listedMarkets, photos, thumbnails, tags: _.split(tags, ','), thumbnailUrl});
            }
            return res.json({ 
                success: true, 
                connectedMarkets: results[0], 
                monthlySales: results[1],
                recentSales: newData,
            });
        });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getSalesAnalyticsByPeriod = async (req, res) => {
    const validateResp  = await utils.validateRequestBody(req.query, ['userId', 'period']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { userId, period, curDate } = req.query;
    const currentDate = curDate ?? moment().format("YYYY-MM-DD");
    const tmpVal = period !== "0" ? period : `DAYOFMONTH('${currentDate}')-1`;

    const params = [];
    let sqlSalesGraph = '';
    if (period == "1") {
        //show 3 hour interval for "Today" filter
        sqlSalesGraph = `SELECT a.fromDate, a.toDate, a.salesCount, a.totalRevenue FROM (
            SELECT  '12am' as fromDate,  '6am' as toDate, 1 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL AND DATE(soldDate) = '${currentDate}'
            AND (HOUR(soldDate) >= 0 AND HOUR(soldDate) < 6)
            AND userId=?
            UNION ALL
            SELECT '6am' as fromDate, '12pm' as toDate, 2 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL AND DATE(soldDate) = '${currentDate}'
            AND (HOUR(soldDate) >=  6 AND HOUR(soldDate) < 12)
            AND userId=?
            UNION ALL
            SELECT '12pm' as fromDate, '6pm' as toDate, 3 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL AND DATE(soldDate) = '${currentDate}'
            AND (HOUR(soldDate) >=  12 AND HOUR(soldDate) < 18)
            AND userId=?
            UNION ALL
            SELECT '6pm' as fromDate, '12am' as toDate, 8 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL AND DATE(soldDate) = '${currentDate}'
            AND (HOUR(soldDate) >= 18)
            AND userId=?
        ) as a ORDER BY a.sort ASC;`;
    } else {
        for(let i = 0; i < 5; i++) {       
            if (period == "0") {
                params.push(`DATE(DATE_ADD(last_day('${currentDate}' - INTERVAL ${i + 1} MONTH), INTERVAL 1 DAY))`)
                params.push(`DATE(last_day('${currentDate}' - INTERVAL ${i} MONTH))`)
            } else {
                params.push(`DATE(DATE_SUB('${currentDate}', INTERVAL ${period * (i + 1)} DAY))`)
                params.push(`DATE(DATE_SUB('${currentDate}', INTERVAL ${(period * i)} DAY))`)
            } 
        }
        //show month as label for filter "This month" and show last day as label for other periods
        sqlSalesGraph = `SELECT a.fromDate, a.toDate, a.salesCount, a.totalRevenue FROM (
            SELECT 
                DATE_FORMAT(${period == "0" ? params[0] : params[1]}, '${period == "0" ? "%b" : "%m-%d-%y"}') as fromDate, 
                ${params[1]} as toDate, 
                1 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL 
            AND (DATE(soldDate) >= ${params[0]} AND DATE(soldDate) <= ${params[1]})
            AND userId=?
            UNION ALL
            SELECT 
                DATE_FORMAT(${period == "0" ? params[2] : params[3]}, '${period == "0" ? "%b" : "%m-%d-%y"}') as fromDate, 
                ${params[3]} as toDate, 
                2 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL 
            AND (DATE(soldDate) >=  ${params[2]} AND DATE(soldDate) <= ${params[3]})
            AND userId=?
            UNION ALL
            SELECT 
                DATE_FORMAT(${period == "0" ? params[4] : params[5]}, '${period == "0" ? "%b" : "%m-%d-%y"}') as fromDate, 
                ${params[5]} as toDate, 
                3 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL 
            AND (DATE(soldDate) >=  ${params[4]} AND DATE(soldDate) <= ${params[5]})
            AND userId=?
            UNION ALL
            SELECT 
            DATE_FORMAT(${period == "0" ? params[6] : params[7]}, '${period == "0" ? "%b" : "%m-%d-%y"}') as fromDate, 
                ${params[7]} as toDate, 
                4 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL 
            AND (DATE(soldDate) >=  ${params[6]} AND DATE(soldDate) <= ${params[7]})
            AND userId=?
            UNION ALL
            SELECT 
            DATE_FORMAT(${period == "0" ? params[8] : params[9]}, '${period == "0" ? "%b" : "%m-%d-%y"}') as fromDate, 
                ${params[9]} as toDate, 
                5 as sort,
                COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue 
            FROM inventory WHERE status='sold' AND soldPlatform IS NOT NULL 
            AND (DATE(soldDate) >=  ${params[8]} AND DATE(soldDate) <= ${params[9]})
            AND userId=?
        ) as a ORDER BY a.sort DESC;`;
    }
    

    try {
        const sql = `SELECT COUNT(id) as salesCount, IFNULL(SUM(soldPrice), 0) as totalRevenue FROM inventory WHERE userId=? 
            AND status='sold' AND soldPlatform IS NOT NULL AND (soldDate >= ${period === "1" ? `'${currentDate}'` : `DATE_SUB('${currentDate}', INTERVAL ` + tmpVal + ` DAY)`});
            
            ${sqlSalesGraph}
            
            SELECT count(*) as count FROM inventory WHERE userId=? AND (createdAt >= ${period === "1" ? `'${currentDate}'` : `DATE_SUB('${currentDate}', INTERVAL ` + tmpVal + ` DAY)`}) AND (status="sold" OR status="active");
            
            SELECT DATE_FORMAT(DATE(createdAt), '%m-%d-%y') as date, COUNT(*) as count FROM inventory 
            WHERE userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL 30 DAY)) AND (status="sold" OR status="active")      
            GROUP BY DATE_FORMAT(DATE(createdAt), '%m-%d-%y') ORDER BY date ASC;`;
        
        pool.query(sql, Array(11).fill(userId), (err, results) => {
            if (err) throw err;
            const [{ salesCount, totalRevenue }] = results[0];  
            return res.json({ 
                success: true, 
                salesCount, 
                totalRevenue, 
                salesGraphData: results[1],
                listingsCount: results[2][0]['count'],
                listingsCountData: results[3],
            });
        });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getStatisticsForPieGraph = async (req, res) => {
  const validateResp  = await utils.validateRequestBody(req.query, ['userId', 'period']);
  if (!validateResp.success) {
      return res.status(400).json(validateResp);
  }
  const { userId, period, curDate} = req.query;
  const currentDate = curDate ?? moment().format("YYYY-MM-DD");
  try {
      const tmpVal = period !== "0" ? period : `DAYOFMONTH('${currentDate}')-1`;
      const sql = `SELECT  a.platform, a.status, IFNULL(b.listing, 0) as listing, IFNULL(b.sales, 0) as sales, IFNULL(b.revenue,0) as revenue
      FROM (
      SELECT 'Poshmark' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM poshmark_accounts WHERE userId=?
      UNION ALL
      SELECT 'Mercari' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM mercari_accounts WHERE userId=?
      UNION ALL
      SELECT 'Depop' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM depop_accounts WHERE userId=?
      UNION ALL
      SELECT 'Ebay' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM ebay_accounts WHERE userId=?
      UNION ALL
      SELECT 'Kidizen' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM kidizen_accounts WHERE userId=?
      UNION ALL
      SELECT 'Grailed' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM grailed_accounts WHERE userId=?
      UNION ALL
      SELECT 'Vinted' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM vinted_accounts WHERE userId=?
      UNION ALL
      SELECT 'Etsy' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM etsy_accounts WHERE userId=?
      UNION ALL
      SELECT 'Shopify' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM shopify_accounts WHERE userId=?
      UNION ALL
      SELECT 'Shopify' as platform, (CASE WHEN IFNULL(id, 0) = 0 THEN 'not connected' ELSE 'Connected' END) as status FROM whatnot_accounts WHERE userId=?
      ) as a

      LEFT JOIN     
      (   SELECT platform, SUM(CASE WHEN groupName = 'listing' THEN 1 ELSE 0 END) as listing,
              SUM(CASE WHEN groupName = 'sales' THEN 1 ELSE 0 END) as sales,
              SUM(CASE WHEN groupName = 'revenue' THEN soldPrice ELSE 0 END) as revenue
          FROM
          (
              SELECT id, platform, groupName, soldPrice FROM (
                  SELECT id, 'Poshmark' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%poshmark%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Mercari' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%mercari%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Depop' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%depop%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Ebay' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%ebay%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Kidizen' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%kidizen%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Grailed' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%grailed%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Vinted' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%vinted%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Etsy' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%etsy%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Shopify' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%shopify%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
                  UNION ALL
                  SELECT id, 'Whatnot' as platform, 'listing' as groupName, soldPrice FROM inventory WHERE listedMarkets LIKE '%whatnot%' AND userId=? AND (createdAt >= DATE_SUB('${currentDate}', INTERVAL  ${tmpVal} DAY))
              ) as a
                      
          UNION ALL            
              SELECT id, (CASE WHEN soldPlatform LIKE '%poshmark%' THEN 'Poshmark'
                      WHEN soldPlatform LIKE '%mercari%' THEN 'Mercari'
                      WHEN soldPlatform LIKE '%depop%' THEN 'Depop'
                      WHEN soldPlatform LIKE '%ebay%' THEN 'Ebay'	
                      WHEN soldPlatform LIKE '%kidizen%' THEN 'Kidizen'
                      WHEN soldPlatform LIKE '%grailed%' THEN 'Grailed'
                      WHEN soldPlatform LIKE '%vinted%' THEN 'Vinted'
                      WHEN soldPlatform LIKE '%etsy%' THEN 'Etsy'
                      WHEN soldPlatform LIKE '%shopify%' THEN 'Shopify'
                      WHEN soldPlatform LIKE '%whatnot%' THEN 'Whatnot'
                      END) as platform, 'sales' as groupName, soldPrice
          FROM inventory
          WHERE userId=? AND status='sold' AND  (soldDate >= DATE_SUB('${currentDate}', INTERVAL ${tmpVal} DAY)) 
                      
          UNION ALL            
              SELECT id, (CASE WHEN soldPlatform LIKE '%poshmark%' THEN 'Poshmark'
                      WHEN soldPlatform LIKE '%mercari%' THEN 'Mercari'
                      WHEN soldPlatform LIKE '%depop%' THEN 'Depop'
                      WHEN soldPlatform LIKE '%ebay%' THEN 'Ebay'	
                      WHEN soldPlatform LIKE '%kidizen%' THEN 'Kidizen'
                      WHEN soldPlatform LIKE '%grailed%' THEN 'Grailed'
                      WHEN soldPlatform LIKE '%vinted%' THEN 'Vinted'
                      WHEN soldPlatform LIKE '%etsy%' THEN 'Etsy'
                      WHEN soldPlatform LIKE '%shopify%' THEN 'Shopify'
                      WHEN soldPlatform LIKE '%whatnot%' THEN 'Whatnot'
                      END) as platform, 'revenue' as groupName, soldPrice
          FROM inventory
          WHERE userId=? AND status='sold' AND (soldDate >= DATE_SUB('${currentDate}', INTERVAL ${tmpVal} DAY))
      ) a GROUP BY a.platform) as b ON a.platform = b.platform`;

      let queryParams = Array(sql.split("userId").length - 1).fill(userId);
      pool.query(sql, queryParams, (err, results) => {
          if (err) throw err;

          //get not connect markets
          const notConnectedMarkets = [];
          Object.entries(MARKETS).forEach(([key, value]) => {                
              const exists = results.filter(data => data.platform == value).length > 0;
              if (!exists) notConnectedMarkets.push(value)
          });

          //merge connected and not connected markets
          results.push({
              platform: notConnectedMarkets.join(', '),
              status: 'Not connected',
              listing: 0,
              sales: 0,
              revenue: 0
          })

          return res.json({ success: true, data: results});
      });
  } catch (e) {
      return res.status(400).json({ success: false, message: e.message });
  }
}

exports.addCreditsFromTrial = async (req, res) => {
  const { referredCode, email } = req.body;
  if (!referredCode && !email) {
    return res.json({ success: true });
  }
  let sql;
  let queryParams = [];
  if (referredCode) {
    sql = 'UPDATE users SET credits=credits+50, affTrialSignUps=affTrialSignUps+1, creditsFromTrial=creditsFromTrial+50 WHERE referralCode=?;'
    queryParams = [referredCode];
  } else if (email) {
    sql = 'UPDATE users SET credits=credits+50, affTrialSignUps=affTrialSignUps+1, creditsFromTrial=creditsFromTrial+50 WHERE email=?;'
    queryParams = [email];
  }
  pool.query(sql, queryParams, (err) => {
    if (err) throw err;
    return res.json({ success: true })
  });
}

exports.addCreditsFromPaid = async (req, res) => {
  const { referredCode, email, amountPaid, usedFirstCommission } = req.body;
  if (!referredCode && !email) {
    return res.json({ success: true });
  }
  let sql;
  let queryParams = [];
  if (referredCode) {
    sql = 'SELECT commissionType, paidConversionRate FROM users WHERE referralCode=?'
    queryParams = [referredCode];
  } else if (email) {
    sql = 'SELECT commissionType, paidConversionRate FROM users WHERE email=?'
    queryParams = [email];
  }
  pool.query(sql, queryParams, (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      return res.json({ success: true });
    }
    const { commissionType, paidConversionRate } = results[0];
    const credits = Math.floor(amountPaid / 100 * paidConversionRate);
    if (commissionType === COMMISSION_TYPE.recurring || (commissionType === COMMISSION_TYPE.firstMonth && !usedFirstCommission)) {
      sql = 'UPDATE users SET credits=credits+?, creditsFromPaid=creditsFromPaid+? WHERE referralCode=?;'
      pool.query(sql, [credits, credits, referredCode], (err) => {
        if (err) throw err;
        return res.json({ success: true });
      });
    } else {
      return res.json({ success: true });
    }
  });
}

exports.getCommissionRate = async (req, res) => {
  const { userId, email } = req.query;
  let sql;
  let queryParams = [];
  if (userId) {
    sql = 'SELECT commissionType, paidConversionRate FROM users WHERE id=?'
    queryParams = [userId]
  } else if (email) {
    sql = 'SELECT commissionType, paidConversionRate FROM users WHERE email=?'
    queryParams = [email];
  }
  pool.query(sql, queryParams, (err, results) => {
    if (err) throw err;
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.userNotFound });
    const { commissionType, paidConversionRate } = results[0];
    return res.json({ success: true, data: { commissionType, paidConversionRate } });
  });
}

exports.isUsedFirstCommission = async (req, res) => {
  const { userId, email } = req.body;
  let sql;
  let queryParams = [];
  if (userId) {
    sql = 'SELECT usedFirstCommission FROM users WHERE id=?';
    queryParams = [userId];
  } else if (email) {
    sql = 'SELECT usedFirstCommission FROM users WHERE email=?'
    queryParams = [email];
  }
  pool.query(sql, queryParams, (err, results) => {
    if (err) throw err;
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.userNotFound });
    const { usedFirstCommission } = results[0];
    return res.json({ success: true, data: { usedFirstCommission } });
  });
}

exports.updateUsedFirstCommission = async (req, res) => {
  const { userId, email } = req.body;
  let sql;
  let queryParams = [];
  if (userId) {
    sql = 'UPDATE users SET usedFirstCommission=1 WHERE id=?'
    queryParams = [userId];
  } else if (email) {
    sql = 'UPDATE users SET usedFirstCommission=1 WHERE email=?'
    queryParams = [email];
  }
  
  pool.query(sql, queryParams, (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
}

exports.getAffiliateTypeAndRate = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['referralCode']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { referralCode } = req.query;
  const sql = 'SELECT affiliateType, affiliateDiscountRate FROM users WHERE referralCode=?'
  pool.query(sql, [referralCode], (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      return res.json({ success: true, data: { affiliateType: "1stMonth", affiliateDiscountRate: 10 } });
    }
    const { affiliateType, affiliateDiscountRate } = results[0];
    return res.json({ success: true, data: { affiliateType, affiliateDiscountRate } });
  })
}

exports.extractCategoryColorSizeConditions = async (market, area, data) => {
  if (!data) {
    return { category: null, color: null, size: null, condition: null }
  }
  if (market === MARKETS.poshmark) {
    const category = _.join(_.compact([data.categories?.departmentLabel, data.categories?.categoryLabel, data.categories?.subCategoryLabel]), ">");
    const color = _.join(_.compact([_.upperFirst(data.itemDetails?.primaryColor), _.upperFirst(data.itemDetails?.secondaryColor)]), ",");
    const size = data.sizes?.sizeObj?.display_with_size_system;
    let condition = null;
    if (data.itemDetails?.nwt === "nwt") {
      condition = "New with tags";
    } else {
      condition = "Pre-Owned";
    }
    return { category, color, size, condition };
  } else if (market === MARKETS.mercari) {

    const category = _.join(_.compact([data.categories?.categoryLabel, data.categories?.subCategoryLabel, data.categories?.sndSubCategoryLabel]), ">");
    const color = data.itemDetails?.colorLabel;
    const size = data.size?.sizeName;
    const conditions = [
      { label: "New (New with tags)", value: 1 },
      { label: "Like new (New without tags)", value: 2 },
      { label: "Good (Gently used)", value: 3 },
      { label: "Fair (Used)", value: 4 },
      { label: "Poor", value: 5 }
    ]
    const condition = conditions.find(c => c.value === data.itemDetails?.condition)?.label;
    return { category, color, size, condition };
  } else if (market === MARKETS.depop) {

    const isKids = data.categories?.isKids;
    const departmentId = data.categories?.departmentVal;
    let department = "Everything-else";
    if (departmentId === "womenswear") {
      department = 'Womenswear'
    } else if (departmentId === "menswear") {
      department = 'Menswear';
    }
    if (isKids) {
      department = 'Kidswear'
    }
    const category = _.join(_.compact([department, _.upperFirst(_.replace(data.categories?.prmCateVal, /-/g, " ")), _.upperFirst(_.replace(data.categories?.subCateVal, /-/g, " "))]), ">");
    const color = _.join(_.compact(data.enhances?.colour?.map(c => _.upperFirst(c))), ",");
    const size = data.categories?.sizeLabel;
    const conditions = [
      { label: "Brand new", value: "brand_new" },
      { label: "Like new", value: "used_like_new" },
      { label: "Used - Excellent", value: "used_excellent" },
      { label: "Used - Good", value: "used_good" },
      { label: "Used - Fair", value: "used_fair" }
    ]
    const condition = conditions.find(c => c.value === data.brandCond?.condition)?.label;
    return { category, color, size, condition };
  } else if (market === MARKETS.ebay) {

    const getEbayCategoryHierarchy = async (categoryId, categoryPath = []) => {
      try {
        const sql = `SELECT categoryParentId, categoryName, categoryLevel FROM ebay_categories_${area} WHERE categoryId=?`
        const [results] = await promisePool.query(sql, [categoryId]);
        if (results.length === 0) {
          return categoryPath;
        }
        const { categoryParentId, categoryName, categoryLevel } = results[0];
        if (categoryLevel === 1) {
          return [categoryName, ...categoryPath];
        }
        return await getEbayCategoryHierarchy(categoryParentId, [categoryName, ...categoryPath]);
      } catch (e) {
        return categoryPath;
      }
    }
    const category = _.join(await getEbayCategoryHierarchy(data.cateAndConds?.categoryId), ' > ');
    const color = data.cateAndConds?.color;
    const size = data.cateAndConds?.size;
    const conditionId = data.cateAndConds?.conditionValue
    const conditionLabel = data.cateAndConds?.conditionLabel
    const conditions = {
      "1000": "NEW",
      "2750": "LIKE_NEW",
      "1500": "NEW_OTHER",
      "1750": "NEW_WITH_DEFECTS",
      "2000": "CERTIFIED_REFURBISHED",
      "2010": "EXCELLENT_REFURBISHED",
      "2020": "VERY_GOOD_REFURBISHED",
      "2030": "GOOD_REFURBISHED",
      "2500": "SELLER_REFURBISHED",
      "3000": "USED_EXCELLENT",
      "4000": "USED_VERY_GOOD",
      "5000": "USED_GOOD",
      "6000": "USED_ACCEPTABLE",
      "7000": "FOR_PARTS_OR_NOT_WORKING",
      "2990": "PRE_OWNED_EXCELLENT",
      "3010": "PRE_OWNED_FAIR",
    }
    return { category, color, size, condition: conditionLabel ?? conditions[conditionId] };
  } else if (market === MARKETS.grailed) {
    const grailedCategories = await fs.readJSON("grailed_apis/grailed-categories.json");
    const departmentName = grailedCategories['categories'][data.categories?.category]?.name;
    const category = _.join(_.compact([_.upperFirst(data.categories?.department), departmentName, data.categories?.subCategoryLabel]), '>');
    const color = _.upperFirst(data.itemDetails?.color);
    const size = _.join(_.split((data.categories?.exactSize ?? data.categories?.size)?.toUpperCase(), "_"), " ");
    const conditions = [
      {
          label: "New/Never Worn",
          value: "is_new",
      },
      {
          label: "Gently Used",
          value: "is_gently_used",
      },
      {
          label: "Used",
          value: "is_used",
      },
      {
          label: "Very Worn",
          value: "is_worn",
      },
    ]
    const condition = conditions.find(c => c.value === data.itemDetails?.condition)?.label;
    return { category, color, size, condition };
  // } else if (market === MARKETS_NOT_SUPPORT.vinted) {
  //   const categoryId = data.categories?.category;
  //   const vintedCategories = await fs.readJSON('vinted_apis/vinted-categories-us.json');
  //   const getVintedCategoryHierarchy = (parentCategories, categoryId, parentCateTitle = null, categoryPath = []) => {
  //     if (parentCateTitle) {
  //       categoryPath.push(parentCateTitle);
  //     }
      
  //     if (!parentCategories || parentCategories.length === 0) {
  //       return null;
  //     }
  //     const category = parentCategories.find(cate => cate.id == categoryId)
  //     if (!!category) {
  //       categoryPath.push(category.title);
  //       return categoryPath;
  //     }
  
  //     const paths = _.compact(parentCategories.map(cate => {
  //       return getVintedCategoryHierarchy(cate['catalogs'], categoryId, cate.title, [...categoryPath])
  //     }));
  
  //     if (paths.length > 0) {
  //       return paths[0];
  //     }
  //   }
  //   const category = _.join(getVintedCategoryHierarchy(vintedCategories, categoryId), ">");
  //   const color = _.join(_.compact(data.categories?.colorLabels), ",");
  //   const size = data.categories.sizeLabel;
  //   const conditions = [
  //       { label: "New with tags", value: "NEW_WITH_TAGS" },
  //       { label: "New without tags", value: "NEW_WITHOUT_TAGS" },
  //       { label: "Very good", value: "VERY_GOOD" },
  //       { label: "Good", value: "GOOD" },
  //       { label: "Satisfacotry", value: "SATISFACOTRY" },
  //   ]
  //   const conditionId = data.categories.condition
  //   return { category, color, size, condition: conditions[conditionId]?.label };
  } else if (market === MARKETS.etsy) {
    const category = _.join(_.compact(data.categories?.category?.fullPath), '>');
    return { category, color: null, size: null, condition: null }
  // } else if (market === MARKETS_NOT_SUPPORT.shopify) {
  //   const category = data.categories?.category?.fullName;
  //   const color = data.categories?.metafields?.find(m => m.key === 'color-pattern')?.jsonValue?.[0]?.displayName;
  //   return { category, color, size: null, condition: null }
  } else if (market === MARKETS.whatnot) {
    const category = _.join(_.compact(data.categories?.fullPath), ">");
    return { category, color: data.colorSizeCond?.color ?? null, size: data.colorSizeCond?.size ?? null, condition: data.colorSizeCond?.condition }
  }
}

exports.getSettings = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId } = req.query;
  let sql;

  sql = 'SELECT * FROM user_settings WHERE userId=?'
  pool.query(sql, [userId], (err, results) => {
    if (err) throw err;
    // console.log("Result:", results);
    if(!results || results.length === 0) return res.json({ success: false, data: {} });
    const data = results[0];
    return res.json({ success: true, data});
  });
}

exports.updateSettings = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'fieldName', 'data']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
 
  const { userId, fieldName, data } = req.body;
  let sql;

  // insert/update magiscriptor_info
  sql = `INSERT INTO user_settings (userId, ${fieldName}) VALUES (?, ?) ON DUPLICATE KEY UPDATE ${fieldName}=?`;
  pool.query(sql, [userId, data, data], (err, result) => {
    if (err) throw err;
    return res.json({ success: true });
  });
}

exports.bulkDeleteMarketInventory = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryIds']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { inventoryIds } = req.body;
    if (inventoryIds.length === 0) {
      return res.json({ success: true });
    }

    const deleteFn = process.env.STORAGE_SERVICE === STORAGE_SERVICES.all ? utils.deleteS3Folder_All : utils.deleteS3Folder;
    //delete all images
    await Promise.all(inventoryIds.map((inventoryId) => {
      deleteFn(process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + inventoryId + '/').catch(() => {});
    }));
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
      return res.json({ success: true });
    }
    pool.query(_.join(queryArr, '; '), queryParams, (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
    
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.checkPublishAvailability = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, inventoryId, markets } = req.query;
  
  const [hasEnoughCredits, publishLog] = await Promise.all([
    utils.isAvailableToCrosslist(userId, inventoryId),
    inventoryId ? promisePool.query('SELECT isPublishing FROM publish_logs WHERE inventoryId=?', [inventoryId]) : null
  ])

  if (publishLog?.[0]?.isPublishing) {
    return res.status(400).json({ success: false, message: Strings.publishInProgress })
  }

  if (markets?.length === 1 && markets?.[0] === `${MARKETS.whatnot}_ca`) {
    return res.json({ success: true });
  }
  
  if (!hasEnoughCredits) {
    return res.status(400).json({ success: false, message: Strings.outOfCredits });
  }

  
  return res.json({ success: true });
}

exports.getTotalSubscriptionAmount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['referredIds']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { referredIds} = req.query;
  try {
    let sql = `SELECT SUM(amountPaid) as totalSubscriptionAmount FROM subscriptions a inner join users b ON a.userId = b.id where a.userId IN (?);`;
 
    pool.query(sql,[referredIds], (err, results) => {
      if (err) throw err;
      const [{ totalSubscriptionAmount }] = results;  
      return res.json({ success: true, totalSubscriptionAmount });
    });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getWithdrawalStatus = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.query;
  try{
    const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getWithdrawalStatus", { params: { userId } })
    const {data} = resp;
    return res.json({...data});
  } catch (e){
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.requestWithdrawal = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'amount']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, amount } = req.body;
  try{
    const resp = await axios.post(process.env.CROSSLISTING_AUTH_URL + "/requestWithdrawal", { userId, amount })
    const {data} = resp;
    if( data?.success === true ){
      let sql = 'UPDATE users SET credits=0 WHERE id=?';;
      pool.query(sql, [userId], (err) => {
        if (err) throw err;
        return res.json({ success: true })
      });
    } else {
      return res.status(400).json({ success: false, message: "Request Failed on auth server" });
    }
  } catch (e){
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.resetCredits = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.body;
  const sql = 'UPDATE users SET credits=0 WHERE id=?'
  pool.query(sql, [userId], (err) => {
    if (err) throw err;
    return res.json({ success: true })
  });
}

exports.rerunEbayDelistAPIForSoldItems_api = async (req, res) => {
  try {
    const sql = 
      `SELECT
        t1.*,
        eb.listedId,
        eb.delistStatus,
        eb.area 
      FROM
        (
        SELECT
          a.id AS inventoryId,
          a.userId,
          a.title,
          a.soldPlatform,
          a.soldDate 
        FROM
          inventory AS a 
        WHERE
          status = "sold" 
          AND soldDate >= "2024-01-01" 
          AND soldPlatform NOT LIKE "%eBay%" 
        ) AS t1
        LEFT JOIN ebay_inventory AS eb ON t1.inventoryId = eb.inventoryId 
      WHERE
        listedId IS NOT NULL 
        AND listedId <> "" 
        AND delistStatus IS NULL 
      ORDER BY
        soldDate;`
    const [results] = await promisePool.query(sql);
    let failed = 0;
    await BluebirdPromise.map(results, async (result) => {
      let { userId, inventoryId, area } = result;
      return ebayAPIs.delistItemOnEbayWithInvenId(inventoryId, area, 'sold')
      .then(()=>{
        console.log("====== success:", {userId, inventoryId, area})
      })
      .catch((e) => {
        sql = 'UPDATE ebay_inventory SET delistStatus=? WHERE inventoryId=? AND area=?'
        pool.query(sql, [e.message , inventoryId, area]);
        console.log("====== err:", {userId, inventoryId, area, msg: e.message})
        failed = failed + 1;
      });
    }, { concurrency: 5 })      
    return res.json({ success: true, data: { status: "finished", total: results.length, failed: failed } });
  } catch (e) {
    let message = e.message;
    if (e.response?.data) {
      message = '[Ebay] ' + e.response?.data?.message;
    }
    console.log("===== rerun delist error:", message)
    return res.status(400).json({ success: false, message });
  }
}

exports.addCategorySizeMappings = async (inventoryId) => {
  try {
    let sql = 'SELECT userId, photos, listedMarkets, importFrom FROM inventory WHERE id=?'
    const [results] = await promisePool.query(sql, [inventoryId]);
    if (results.length === 0) return;
    let { userId, photos, listedMarkets, importFrom } = results[0];
    listedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    if (importFrom) {
      listedMarkets = _.uniq([...listedMarkets, importFrom])
    }

    let categorySizeData = await Promise.all(listedMarkets.map(listedMarket => new Promise(async (res, rej) => {
      try {
        const [marketName, area] = _.split(listedMarket, '_');
        const [marketInvData] = await promisePool.query(`SELECT categoryName, data, sizeName FROM ${marketName.toLowerCase()}_inventory WHERE inventoryId=? AND area=?`, [inventoryId, area])
        const category = marketInvData[0]?.categoryName?.split('>').map(c => _.trim(c)).join(' > ');
        const data = JSON.parse(marketInvData[0]?.data);
        let size;
        if (marketName === MARKETS.poshmark) {
          const { sizes } = data;
          if (!sizes.sizeSetTags || !sizes.sizeObj) {
            console.log("Poshmark failed Sizes: ", { inventoryId, sizes });
          }
          size = _.join(_.compact([sizes.sizeSetTags?.[0], sizes.sizeObj?.display]), ' > ');
        } else if (marketName === MARKETS.mercari) {
          size = data.size.sizeName;
        } else if (marketName === MARKETS.depop) {
          size = data.categories.sizeLabel
        } else if (marketName === MARKETS.ebay) {
          size = _.join(_.compact([data.productAspects['Size Type']?.[0], data.productAspects['Size']?.[0]]), ' > ');
        // } else if (marketName === MARKETS_NOT_SUPPORT.kidizen) {
        //   size = _.join(_.compact([data.categories.size, data.categories.sizeLabel]), ' > ');
        } else if (marketName === MARKETS.grailed) {
          size = data.categories.size ?? data.categories.exactSize
        // } else if (marketName === MARKETS_NOT_SUPPORT.vinted) {
        //   size = data.categories.sizeLabel;
        } else if (marketName === MARKETS.etsy) {
          // No size option for etsy
        } else if (marketName === MARKETS.whatnot) {
          size = data.extraData?.size
        }
        let market = marketName;
        // if (marketName === MARKETS.poshmark || marketName === MARKETS.ebay || marketName === MARKETS_NOT_SUPPORT.vinted) {
        if (marketName === MARKETS.poshmark || marketName === MARKETS.ebay) {
          market = listedMarket;
        }
  
        res({ category, size, market });
      } catch (e) {
        res(null);
      }
    })));

    // photos = _.split(photos, ',');
    // const imageBase64s = await Promise.all(photos.map(photo => new Promise(async (res) => {
    //   try {
    //     const fileExt = _.last(_.split(photo, '.'));
    //     if (IMAGE_EXTENSIONS.includes(_.toLower(fileExt))) {
    //       const s3Key = process.env.SERVER_ID + '/prod/inventory/' + inventoryId + '/' + photo;
    //       const s3Url = await utils.getS3SignedUrl(s3Key);
    //       const resp = await axios.get(s3Url, { responseType: 'arraybuffer' });
    //       const imageBase64 = Buffer.from(resp.data).toString('base64');
    //       return res(imageBase64);
    //     } else {
    //       return res(null);
    //     }
    //   } catch (e) {
    //     return res(null);
    //   }
    // })));

    const data = {
      userId,
      // imgVector: await utils.getAvgEmbeddingFromPhotos(_.compact(imageBase64s)),
    };
    categorySizeData = _.compact(categorySizeData);
    categorySizeData.forEach(c => {
      if (c.category) {
        data[c.market.toLowerCase()] = {
          category: c.category,
          size: c.size
        }
      }
    })
    await axios.post(process.env.CROSSLISTING_AUTH_URL + '/addCategorySizeMappings', data)
  } catch (e) {
    console.log(e, { method: 'addCategorySizeMappings' })
  }
}

exports.updateCurPackageName = async (req, res) => {
  const validateRes = await utils.validateRequestBody(req.body, ['userId', 'packageName']);
  if (!validateRes.success) {
    return res.status(400).json(validateRes);
  }
  const { userId, packageName } = req.body;
  try {
    if (!OLD_CL_PACKAGES.includes(packageName) && !MERGED_PACKAGES.includes(packageName)) {
      return res.status(400).json({ success: false, message: Strings.invalidPackageName })
    }
    // Old CL iOS - com.crosslisting
    // Old CL Android - com.crosslistings
    await promisePool.query("UPDATE users SET packageName=? WHERE id=?", [packageName, userId])
    return res.json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.linkedPoshAcc = async (req, res) => {
  const validateRes = await utils.validateRequestBody(req.body, ['email', 'poshInfo']);
  if (!validateRes.success) {
    return res.status(400).json(validateRes);
  }
  const { email, poshInfo } = req.body;
  let sql = 'SELECT id FROM users WHERE email=?'
  const [users] = await promisePool.query(sql, [email]);
  if (users.length === 0) {
    return res.status(400).json({ success: false, message: Strings.userNotFound })
  }
  const { id: userId } = users[0];

  // Check if posh account is linked in the area
  sql = 'SELECT * FROM poshmark_accounts WHERE userId=? AND area=?; SELECT id, pmUserId FROM observers WHERE userId=? '
  const [[poshAccounts, observers]] = await promisePool.query(sql, [userId, poshInfo.area, userId]);
  if (poshAccounts.length > 0) {
    return res.status(400).json({ success: false, message: Strings.pmAccountAlreadyLinked });
  }
  const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
  const encryptedPwd = cryptr.encrypt(poshInfo.password);
  const observerSql = utils.getObserverQueryFromMarketId(observers[0]?.id, userId, observers[0]?.pmUserId, poshInfo.uid, poshInfo.area, "pmUserId", "pmObservedAt");
  // Add posh account details and observers table
  sql = 'INSERT INTO poshmark_accounts (userId, fullName, username, email, password, pmUserId, pmExtUid, gender, area, ' + 
        'roles, userImg, userCreatedAt, cookie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' + 
        'ON DUPLICATE KEY UPDATE userId=?, fullName=?, username=?, email=?, password=?, pmExtUid=?, gender=?, area=?, ' + 
        'roles=?, userImg=?, userCreatedAt=?, cookie=?, expiredAt=NULL, isExpired=?, expiredReason=NULL; ' + observerSql;
  await promisePool.query(sql, [userId, poshInfo.fn, poshInfo.dh, poshInfo.em, encryptedPwd, poshInfo.uid, poshInfo.extuid, poshInfo.ge, poshInfo.area, 
                                _.join(poshInfo.roles, ','), poshInfo.uit, poshInfo.cat, poshInfo.cookie,
                                userId, poshInfo.fn, poshInfo.dh, poshInfo.em, encryptedPwd, poshInfo.extuid, poshInfo.ge, poshInfo.area, 
                                _.join(poshInfo.roles, ','), poshInfo.uit, poshInfo.cat, poshInfo.cookie, false]);
  return res.json({ success: true });
}

exports.getAffiliatesData = async (req, res) => {
  const validateRes = await utils.validateRequestBody(req.query, ['email']);
  if (!validateRes.success) {
    return res.status(400).json(validateRes);
  }
  const { email } = req.query;
  const sql = 'SELECT affLinkClicks, affTrialSignUps, creditsFromPaid, creditsFromTrial, credits, commissionType, paidConversionRate, usedFirstCommission, affiliateType, ' + 
              'affiliateDiscountRate, usedFirstAffiliate FROM users WHERE email=?'
  const [users] = await promisePool.query(sql, [email]);
  return res.json({ success: true, data: users[0] });
}

exports.addOldPSKSubscription = async (req, res) => {
  const validateRes = await utils.validateRequestBody(req.body, ['subscription', 'customerId']);
  if (!validateRes.success) {
    return res.status(400).json(validateRes);
  }
  const { subscription, customerId } = req.body;
  let sql = 'SELECT id, relistingCount FROM users WHERE sCusId=?'
  const [users] = await promisePool.query(sql, [customerId]);
  let { id: userId, relistingCount } = users[0];
  if (!userId) {
    return res.json({ success: true });
  }
  const subscriptionId = subscription.id;
  const amountPaid = subscription.items.data[0].plan.amount;
  const startedAt = new Date(subscription.current_period_start * 1000);
  const endAt = new Date(subscription.current_period_end * 1000);
  const priceId = subscription.items.data[0].price.id;
  const productId = utils.getSubscriptionProductId(priceId);
  if (!productId) {
    return res.json({ success: true });
  }
  relistingCount += 10;
  if (relistingCount > 20) {
    relistingCount = 20;
  }
  sql = 'UPDATE users SET totalCount=totalCount+25, relistingCount=? WHERE id=?; ' + 
        'INSERT INTO subscriptions (userId, subscriptionId, customerId, amountPaid, subscriptionType, startedAt, endAt) VALUES (?, ?, ?, ?, ?, ?, ?) ' + 
        'ON DUPLICATE KEY UPDATE amountPaid=?, subscriptionType=?, startedAt=?, endAt=?';
  await promisePool.query(sql, [relistingCount, userId, userId, subscriptionId, customerId, amountPaid, productId, startedAt, endAt, 
                                amountPaid, productId, startedAt, endAt]);
  return res.json({ success: true });
}

exports.getUnreadAlerts = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.query;
  const sql = 'SELECT * FROM alerts WHERE userId=? AND hasSeen=0 AND isImportant=1'
  const [results] = await promisePool.query(sql, [userId]);
  return res.json({ success:true, data: results.map(i => ({ ...i, platform: "Crosslisting" })) });
}

exports.updateUnreadAlerts = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'alertIds']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, alertIds } = req.body;
  const sql = 'UPDATE alerts SET hasSeen=1 WHERE userId=? AND id IN (?)'
  await promisePool.query(sql, [userId, alertIds]);
  return res.json({ success: true });
}

exports.scanAllClosets_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { userId } = req.body;
    const resp = await this.scanAllClosets(userId);
    return res.json(resp);   
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.scanAllClosets = async (userId) => { 
  const accounts = await this.getAllAccounts(userId);
  const inventoryScannedEvent = "inventoryScanned"
  const closetsScannedEvent = "closetsScanned"
  const scanCompletedEvent = "scanCompleted"
  const scanFailed = "scanFailed"

  const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId; ///  the userId field could be either user id, or socket instance
  try {    
    console.time("totalTime:" + userId);
    console.time("scanInventoryTime:" + userId);
    const inventoryItems = await getInventoryItems(userId);
    
    if(!!socket) {
      socket.emit(inventoryScannedEvent, {inventoryLength: inventoryItems.length});
    }
    console.timeEnd("scanInventoryTime:" + userId);
    console.log("===== all inventory items:", inventoryItems.length);
  
    console.time("scanTime:" + userId);
    const { allClosets, successMarkets, failedMarkets } = await this.scanClosets(accounts);
    if(!!socket) {
      socket.emit(closetsScannedEvent, {successMarkets, failedMarkets});
    }
    console.timeEnd("scanTime:" + userId);

    const filteredItems = filterAlreadyImportedItems(allClosets, inventoryItems);
    const matchedItems = await matchItemsWithWorkers(filteredItems, inventoryItems, userId);

    // Sorting the array by title field
    matchedItems.sort((a, b) => {
      if (a.title < b.title) return -1;  // a should come before b
      if (a.title > b.title) return 1;   // a should come after b
      return 0;  // a and b are equal
    });
    if(!!socket) {
      socket.emit(scanCompletedEvent, {data: matchedItems, successMarkets, failedMarkets});
    }
    console.timeEnd("totalTime:" + userId);
    return { success: true, data: matchedItems, successMarkets, failedMarkets };
  } catch (e) {
    if(!!socket) {
      socket.emit(scanFailed, {message: e.message});
    }
    console.error("##### scanAllClosets error:", e);
    throw e;
  }
};

async function getInventoryItems(userId) {
  const sql = `SELECT id as inventoryId, title, description, listedMarkets, photos, thumbnails 
               FROM inventory 
               WHERE userId = ? AND status='active';`;
  const [inventoryResults] = await promisePool.query(sql, [userId]);

  return await BluebirdPromise.map(inventoryResults, async inventoryItem => {
    const photos = _.uniq(_.compact(_.split(inventoryItem.photos, ',')));
    const thumbnails = _.uniq(_.compact(_.split(inventoryItem.thumbnails, ',')));
    const arrListedMarkets = inventoryItem.listedMarkets ? JSON.parse(inventoryItem.listedMarkets).filter(market => !Object.values(MARKETS_NOT_SUPPORT).some(s => market.includes(s))) : [];
    const thumbnailUrl = await getThumbnailUrl(inventoryItem.inventoryId, thumbnails, photos);
    const { listedIds, existings } = await getListedIds(arrListedMarkets, inventoryItem.inventoryId);

    return {
      inventoryIds: [inventoryItem.inventoryId],
      title: inventoryItem.title,
      description: inventoryItem.description,
      listedMarkets: arrListedMarkets,
      listedIds,
      imageUrls: Array(arrListedMarkets.length).fill(thumbnailUrl.split('?')[0]),
      existings
    };
  }, { concurrency: 50 });
}

async function getThumbnailUrl(inventoryId, thumbnails, photos) {
  const thumbnailExists = thumbnails?.[0] && await utils.checkFileExistence(`${process.env.SERVER_ID}/prod/inventory/${inventoryId}/${thumbnails[0]}`);
  return thumbnailExists 
    ? await utils.getS3SignedUrl(`${process.env.SERVER_ID}/prod/inventory/${inventoryId}/${thumbnails[0]}`) 
    : await utils.getS3SignedUrl(`${process.env.SERVER_ID}/prod/inventory/${inventoryId}/${photos[0]}`);
}

async function getListedIds(arrListedMarkets, inventoryId) {
  const listedIds = [];
  const existings = [];
  const promises = arrListedMarkets.map(async listedMarket => {
    const [market, area] = listedMarket.split("_");
    if (!Object.values(MARKETS).includes(market)) return;

    const sql = `SELECT listedId, existing FROM ${market.toLowerCase()}_inventory 
                 WHERE inventoryId=? AND area=?;`;
    const [listedItems] = await promisePool.query(sql, [inventoryId, area]);

    if (listedItems.length > 0) {
      const { listedId, existing } = listedItems[0];
      listedIds.push(listedId);
      existings.push(1);
      // existings.push(existing);
    } else {
      listedIds.push(null);
      existings.push(0);
    }
  });

  await Promise.all(promises);
  return { listedIds, existings };
}

exports.scanClosets = async (accounts) => {
  const promises = [];

  Object.keys(MARKETS).forEach(market => {
    SUPPORTED_AREAS.forEach(area => {
      if (accounts[market][area]) {
        if (accounts[market][area].isExpired) {
          return promises.push(Promise.reject({ market, area, message: "Account is expired" }));
        }
        const marketUserIdField = getMarketUserIdField(market)
        let userId;
        if (market == MARKETS.depop.toLowerCase()) {
          userId = accounts[market][area].userInfo[marketUserIdField];
        } else {
          userId = accounts[market][area][marketUserIdField];
        }
        const apiFunction = this.getApiFunction(market);
        promises.push(this.scanCloset(apiFunction, userId, market, area));
      }
    });
  });

  const results = await Promise.allSettled(promises);
  return processClosetResults(results);
}

function getMarketUserIdField(market) {
  const UserIdFieldMap = {
    [MARKETS.poshmark.toLowerCase()]: "pmUserId",
    [MARKETS.mercari.toLowerCase()]: "mcrUserId",
    [MARKETS.depop.toLowerCase()]: "dpUserId",
    [MARKETS.ebay.toLowerCase()]: "ebayUserId",
    [MARKETS.grailed.toLowerCase()]: "gdUserId",
    // [MARKETS_NOT_SUPPORT.vinted.toLowerCase()]: "vdUserId",
    [MARKETS.etsy.toLowerCase()]: "etUserId",
    // [MARKETS_NOT_SUPPORT.shopify.toLowerCase()]: "shUserId",
    [MARKETS.whatnot.toLowerCase()]: "wnUserId",
  };
  return UserIdFieldMap[market];
}

exports.getApiFunction = (market) => {
  const apiMap = {
    [MARKETS.poshmark.toLowerCase()]: poshmarkAPIs.getAllPoshmarkClosets,
    [MARKETS.mercari.toLowerCase()]: mercariAPIs.getAllMercariClosets,
    [MARKETS.depop.toLowerCase()]: depopAPIs.getAllDepopClosets,
    [MARKETS.ebay.toLowerCase()]: ebayAPIs.getAllEbayClosets,
    [MARKETS.grailed.toLowerCase()]: grailedAPIs.getAllGrailedClosets,
    // [MARKETS_NOT_SUPPORT.vinted.toLowerCase()]: vintedAPIs.getAllVintedClosets,
    [MARKETS.etsy.toLowerCase()]: etsyAPIs.getAllEtsyClosets,
    // [MARKETS_NOT_SUPPORT.shopify.toLowerCase()]: shopifyAPIs.getAllShopifyClosets,
    [MARKETS.whatnot.toLowerCase()]: whatnotAPIs.getAllWhatnotClosets,
  };
  return apiMap[market];
}

function getImageUrl(market, item) {
  let imageUrl;
  if (market === MARKETS.poshmark.toLowerCase()){
    imageUrl = _.replace(item.picture_url, "m_", "s_");
  } else if (market === MARKETS.mercari.toLowerCase()){
    imageUrl = item.photos[0]?.thumbnail;
  } else if (market === MARKETS.depop.toLowerCase()){
    const picFormats = Object.values(item.pictures_data[0].formats);
    const widthArr = picFormats.map(p => p.width);
    const minWidth = Math.min(...widthArr);
    const minWidthPic = picFormats.find(p => p.width === minWidth).url;
    imageUrl = minWidthPic;
  } else if (market === MARKETS.ebay.toLowerCase()){
    imageUrl = item.pictureDetails.PictureURL;
  } else if (market === MARKETS.grailed.toLowerCase()
    || market === MARKETS.etsy.toLowerCase()
    // || market === MARKETS_NOT_SUPPORT.vinted.toLowerCase()
    // || market === MARKETS_NOT_SUPPORT.shopify.toLowerCase()
    || market === MARKETS.whatnot.toLowerCase()){
    imageUrl = item.imageUrl;
  }
  return imageUrl;
}

exports.scanCloset = async (apiFunction, userId, market, area)  => {
  try {
    const data = await apiFunction(userId);
    const closet = data.map(item => ({
      title: item.title || item.name || _.truncate(item.description.split(/[.!?]/)[0].trim(), { length: 100, omission:"" }),
      description: item.description,
      listedId: item.id,
      imageUrl: getImageUrl(market, item),
      listedMarket: `${MARKETS[market]}_${area}`
    }));

    return { listedMarket: `${MARKETS[market]}_${area}`, closet };
  } catch(e) {
    const error = new Error(e.message);
    error.market = market;
    error.area = area;
    throw error;
  }
}

function processClosetResults(results) {
  let allClosets = [];
  const successMarkets = [];
  const failedMarkets = [];

  results.forEach(result => {
    if (result.status === 'fulfilled') {
      console.log("===== scan result:", { market: result.value.listedMarket, count: result.value.closet.length });
      successMarkets.push({ market: result.value.listedMarket, count: result.value.closet.length });
      allClosets.push(...result.value.closet);
    } else {
      console.log("===== scan failed market:", { market: `${MARKETS[result.reason.market]}_${result.reason.area}`, reason: result.reason.message });
      failedMarkets.push({ market: `${MARKETS[result.reason.market]}_${result.reason.area}`, reason: result.reason.message });
    }
  });

  return { allClosets, successMarkets, failedMarkets };
}

function filterAlreadyImportedItems(allClosets, inventoryItems) {
  return allClosets.filter(item => 
    inventoryItems.findIndex(inventoryItem => inventoryItem.listedIds.includes(`${item.listedId}`)) === -1
  );
}

async function matchItemsWithWorkers(allClosets, inventoryItems, userId) {
  const titleSimilarityLimit = 90;
  const descriptionSimilarityLimit = 90;

  return new Promise((resolve, reject) => {
    const worker = new Worker('./rest_apis/matcherWorker.js', {workerData: { allClosets, inventoryItems, titleSimilarityLimit, descriptionSimilarityLimit, userId }});

    worker.on('message', (result) => {
      resolve(result);
    });

    worker.on('error', reject);
    worker.on('exit', (code) => {
      if (code !== 0) reject(new Error(`Worker stopped with exit code ${code}`));
    });
  });
}
exports.importUniversalItem = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'item']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try{
    const { userId, item } = req.body;
    const data = await this.importUniversalItem_api(userId, item);
    if (!data.success) {
      return res.status(400).json({ success: false, message: data?.message || "Failed to import item" });
    }
    return res.json({ success: true, inventoryId: data.inventoryId, importedMarkets: data.importedMarkets, failedMarkets: data.failedMarkets });
  } catch (e){
    console.log("####### universal import err:", e.message);
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.importUniversalItem_api = async (userId, item) => {
  try {
    const {inventoryIds, listedMarkets:importMarkets, listedIds, title, description, existings} = item;
    const accounts = await this.getAllAccounts(userId);
    
    // console.log("======= Importing item:", item);
    // create importing promises
    let sql = "";
    let promises = [];
    importMarkets.map((importMarket, index) => {
      const [market, area] = importMarket.split("_");
      if (existings[index] == "1"){
        if(inventoryIds.length > 1){
          sql += `UPDATE ${market.toLowerCase()}_inventory SET inventoryId=${inventoryIds[0]}, updatedAt=NOW(), updatedBy="user" WHERE userId=${userId} AND listedId="${listedIds[index]}";`
        }
      } else { // if not imported market
        let marketUserId;
        switch (market){
          case MARKETS.poshmark:
            marketUserId = accounts[market.toLowerCase()][area].pmUserId;
            promises.push(new Promise(async (resolve, reject) => {
              try {
                const itemInfo = await poshmarkAPIs.getPoshmarkItemDetails(marketUserId, listedIds[index]);
                const itemData = await utils.processItemFromPoshmark(itemInfo);
                resolve({importMarket, itemData, itemId:listedIds[index]});
              } catch (e) { 
                reject({importMarket, message: e.message});
              }
            }));
            break;
          case MARKETS.mercari:
            marketUserId = accounts[market.toLowerCase()][area].mcrUserId;
            promises.push(new Promise(async (resolve, reject) => {
              try {
                const item = await mercariAPIs.getMercariItemDetails(marketUserId, listedIds[index]);
                const title = item.name;
                const description = item.description;
                const condition = item.itemCondition;
                const brand = item.brand?.brandName ?? null;
                const tags = _.join(item.tags?.tags, ',');
                const listingPrice = `${item.price / 100}`;
                const originPrice = `${item.originalPrice / 100}`;
                const assets = item.photos;
                const categories = item.itemCategoryHierarchy
                const size = item.itemSize;
                const currency = 'USD';
                const seller = item.seller.sellerName;
                const itemInfo = {
                  id: item.itemId,
                  assets,
                  itemDetails: { title, description, brand, condition, tags, categories, size },
                  prices: { listingPrice, originPrice, currency },
                  seller
                } 
                const itemData = await utils.processItemFromMercari(itemInfo);
                resolve({importMarket, itemData, itemId:listedIds[index]});
              } catch (e) { 
                reject({importMarket, message: e.message});
              }
            }));
            break;
          case MARKETS.depop:
            marketUserId = accounts[market.toLowerCase()][area].userInfo.dpUserId;
            promises.push(new Promise(async (resolve, reject) => {
              try {
                const itemInfo = await depopAPIs.getDepopItemDetails(marketUserId, listedIds[index]);
                const itemData = await utils.processItemFromDepop(itemInfo);
                resolve({importMarket, itemData, itemId:listedIds[index], slug: itemInfo.slug});
              } catch (e) { 
                reject({importMarket, message: e.message});
              }
            }));
            break;
          case MARKETS.ebay:
            marketUserId = accounts[market.toLowerCase()][area].ebayUserId;
            promises.push(new Promise(async (resolve, reject) => {
              try {
                const itemInfo = await ebayAPIs.getEbayItemDetails(marketUserId, listedIds[index]);
                const itemData = await utils.processItemFromEbay(itemInfo);
                resolve({importMarket, itemData, itemId:listedIds[index]});
              } catch (e) { 
                reject({importMarket, message: e.message});
              }
            }));
            break;
          case MARKETS.grailed:
            marketUserId = accounts[market.toLowerCase()][area].gdUserId;
            promises.push(new Promise(async (resolve, reject) => {
              try {
                const itemInfo = await grailedAPIs.getGrailedItemDetails(marketUserId, listedIds[index]);
                const itemData = await utils.processItemFromGrailed(itemInfo);
                resolve({importMarket, itemData, itemId:listedIds[index]});
              } catch (e) { 
                reject({importMarket, message: e.message});
              }
            }));
            break;
          // case MARKETS_NOT_SUPPORT.vinted:
          //   marketUserId = accounts[market.toLowerCase()][area].vdUserId;
          //   promises.push(new Promise(async (resolve, reject) => {
          //     try {
          //       const itemInfo = await vintedAPIs.getVintedItemDetails(marketUserId, listedIds[index]);
          //       const itemData = await utils.processItemFromVinted(itemInfo);
          //       resolve({importMarket, itemData, itemId:listedIds[index]});
          //     } catch (e) { 
          //       reject({importMarket, message: e.message});
          //     }
          //   }));
          //   break;
          case MARKETS.etsy:
            marketUserId = accounts[market.toLowerCase()][area].etUserId;
            promises.push(new Promise(async (resolve, reject) => {
              try {
                const itemInfo = await etsyAPIs.getEtsyItemDetails(marketUserId, listedIds[index]);
                const itemData = await utils.processItemFromEtsy(itemInfo);
                resolve({importMarket, itemData, itemId:listedIds[index]});
              } catch (e) { 
                reject({importMarket, message: e.message});
              }
            }));
            break;
          // case MARKETS_NOT_SUPPORT.shopify:
          //   marketUserId = accounts[market.toLowerCase()][area].shUserId;
          //   promises.push(new Promise(async (resolve, reject) => {
          //     try {
          //       const itemInfo = await shopifyAPIs.getShopifyItemDetails(marketUserId, listedIds[index]);
          //       const itemData = utils.processItemFromShopify(itemInfo);
          //       resolve({importMarket, itemData, itemId:listedIds[index], slug: itemInfo.slug});
          //     } catch (e) { 
          //       reject({importMarket, message: e.message});
          //     }
          //   }));
          //   break;
          case MARKETS.whatnot:
            marketUserId = accounts[market.toLowerCase()][area].wnUserId;
            promises.push(new Promise(async (resolve, reject) => {
              try {
                const itemInfo = await whatnotAPIs.getWhatnotItemDetails(marketUserId, listedIds[index], uuidv4(), uuidv4())
                if (!itemInfo.category?.id) {
                  return reject({ importMarket, message: "Invalid category." });
                }
                const sessionId = uuidv4();
                const viewId = uuidv4();
                const [shippingProfiles, categoryDetails] = await Promise.all([
                  whatnotAPIs.getWhatnotShippingProfile(marketUserId, sessionId, viewId, itemInfo.category.id),
                  whatnotAPIs.getWhatnotCategoryDetails(itemInfo.category.id)
                ])
                
                const itemData = await utils.processItemFromWhatnot(itemInfo, shippingProfiles, categoryDetails);
                resolve({ importMarket, itemData, itemId: listedIds[index] });
              } catch (e) {
                reject({ importMarket, message: e.message });
              }
            }));
            break;
        }
      }
    });

    // update existing item's inventory id
    if (sql != ""){
      // console.log("======= update query:", sql);
      await promisePool.query(sql);
    }

    // get promise results
    let importDatas = [];
    if(promises.length > 0){
      importDatas = await Promise.allSettled(promises);
    } else {
      // console.log("####### Already exists in your inventory:", title);
      // return res.json({success: true, existing: true, message:"Already exists in your inventory"});
    }

    const importFailedMarkets = [];    
    let invId = null;
    if(inventoryIds.length === 0){ // if need to create inventory
      const primaryMarketData = importDatas.find(importData => importData.status === 'fulfilled');
      if(!primaryMarketData){
        console.error("####### Failed to get item details:", JSON.stringify({title, importDatas}));
        return { success: false, message:"Failed to get item details" };
      }
      const primaryMarket = primaryMarketData?.value.importMarket;
      const inventoryData = { 
        mode: "active", 
        userId, 
        importFrom: primaryMarket,
        slug: primaryMarketData.value.slug,
        data: primaryMarketData.value.itemData.market_data, 
        ...primaryMarketData.value.itemData.inventory_data
      };

      //save primary market
      const resp = await this.saveImportedListing(inventoryData);
      invId = resp.id;

      // remove the primary market data
      importDatas = importDatas.filter(importData => importData.value?.importMarket !== primaryMarket);
    } else {
      invId = inventoryIds[0];
    }

    // import newly added items tot the inventoryId
    for (const importData of importDatas) {
      if (importData.status === 'fulfilled') {
        const [market, area] = importData.value.importMarket.split("_");
        await this.saveMarketInventory(userId, invId, importData.value.itemData.market_data ?? "", importData.value.itemId, area, market, importData.value.slug, "active");
      } else {
        //failed to get item data
        importFailedMarkets.push({market: importData.reason.importMarket, message: importData.reason.message});
      }
    }

    // delete merged inventory item
    if(inventoryIds.length > 1){
      const deleteInvIds = inventoryIds.slice(1);
      for(const deleteInvId of deleteInvIds ){
        await utils.deleteInventory(deleteInvId);
      }
    }

    // update db
    let arrIncompleteMarkets = [];
    let arrListedMarkets = [];
    if (inventoryIds.length > 0){
      sql = `SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=${inventoryIds[0]};`
      const [results] = await promisePool.query(sql);
      if (results?.length > 0){
        const { listedMarkets, incompleteMarkets } = results[0];
        arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
        arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
      }
    }
    
    const importSuccessMarkets = importMarkets.filter(m => !importFailedMarkets.map(f => f.market).includes(m));
    arrIncompleteMarkets.filter(market => !importSuccessMarkets.includes(market));
    arrListedMarkets = _.uniq([...arrListedMarkets, ...importSuccessMarkets]);
    sql = 'UPDATE inventory SET listedMarkets=?, incompleteMarkets=? WHERE id=?;';
    await promisePool.query(sql, [JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), invId]);
    return { success: true, inventoryId: invId, importedMarkets:importSuccessMarkets, failedMarkets:importFailedMarkets };
  } catch (e) {
    //console.log("####### universal import err:", e.message);
    return { success: false, message: e.message };
  }
}

exports.addVintedAccount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'vdAccount']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, vdAccount } = req.body;
  const { email, password, country, vdUserId, vdUsername, cookie, accessToken, tokenCreatedAt, refreshToken } = vdAccount;
  let sql = 'SELECT * FROM vinted_accounts WHERE vdUserId=?; SELECT id, vdUserId FROM observers WHERE userId=?'
  const [results] = await promisePool.query(sql, [vdUserId, userId]);
  if (results[0].length > 0) {
    return res.status(400).json({ success: false, message: `Your vinted account(${results[0][0].vdUsername}) is already linked.` })
  }
  const cryptr = new Cryptr(process.env.VINTED_PWD_SECRET_KEY);
  const encryptedPwd = cryptr.encrypt(password);
  sql = 'INSERT INTO vinted_accounts (userId, vdUserId, vdUsername, email, password, country, cookie, accessToken, tokenCreatedAt, refreshToken) ' + 
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE userId=?, vdUsername=?, email=?, password=?, country=?, cookie=?, accessToken=?, ' + 
        'tokenCreatedAt=?, refreshToken=?, isExpired=0; ';  
  sql += utils.getObserverQueryFromMarketId(results[1]?.[0]?.id, userId, results[1]?.[0]?.vdUserId, vdUserId, country, "vdUserId", "vdObservedAt")
  await promisePool.query(sql, [userId, vdUserId, vdUsername, email, encryptedPwd, country, cookie, accessToken, tokenCreatedAt, refreshToken,
                                userId, vdUsername, email, encryptedPwd, country, cookie, accessToken, tokenCreatedAt, refreshToken]);
  return res.json({ success: true })
}

exports.getMercariOTLSetting = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.query;
  let sql = 'SELECT name FROM mercari_accounts WHERE userId=?';
  const [resultsAccount] = await promisePool.query(sql, [userId]);
  if (resultsAccount.length === 0) {
    return res.status(400).json({ success: false, message: "Please link your Mercari account to get OTL settings." });
  }
  const mercariName = resultsAccount[0].name;
  
  const isEnabled = await utils.getStatusAutomation(userId, MARKETS.mercari, mercariName)

  if (!isEnabled) {
    return res.json({ success: true, data: [] });;
  }

  sql = 'SELECT userId, enabled, discountPercentage, maxDiscountAllowedPercentage, sendOfferInterval, minLikersForOffer, lastOfferSentAt FROM mercari_otl_settings WHERE userId=?';
  pool.query(sql, [userId], (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      return res.json({ success: true, data: [] });
    }
    return res.json({ success: true, data: results[0] });
  });
}

exports.updateMercariOTLSetting = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'enabled', 'discountPercentage', 'maxDiscountAllowedPercentage', 'sendOfferInterval', 'minLikersForOffer']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, enabled, discountPercentage, maxDiscountAllowedPercentage, sendOfferInterval, minLikersForOffer } = req.body;

  //get the name from mercari_accounts using userId
  const sqlCheck = 'SELECT name FROM mercari_accounts WHERE userId=?';

  const [results] = await promisePool.query(sqlCheck, [userId]);

  if (results.length === 0) {
    return res.status(400).json({ success: false, message: "Please link your Mercari account to enable OTL feature." });
  }
  const mercariName = results[0].name;
  
  const isEnabled = await utils.getStatusAutomation(userId, MARKETS.mercari, mercariName)

  if (!isEnabled) {
    return res.status(400).json({ success: false, message: "Please enable Mercari automation to use OTL feature." });
  }

  let sql = 'INSERT INTO mercari_otl_settings (userId, enabled, discountPercentage, maxDiscountAllowedPercentage, sendOfferInterval, minLikersForOffer) VALUES (?, ?, ?, ?, ?, ?) ' + 
            'ON DUPLICATE KEY UPDATE enabled=?, discountPercentage=?, maxDiscountAllowedPercentage=?, sendOfferInterval=?, minLikersForOffer=?';
  let queryParams = [userId, enabled, discountPercentage, maxDiscountAllowedPercentage, sendOfferInterval, minLikersForOffer, enabled, discountPercentage, maxDiscountAllowedPercentage, sendOfferInterval, minLikersForOffer];
  pool.query(sql, queryParams, (err, result) => {
    if (err) throw err;
    return res.json({ success: true, data: { id: result.insertId } });
  });
}

exports.updateRelistsBlacklistItems = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, [
    "userId",
    "market",
    "marketUserId",
    "country",
    "relistsBlacklistItems",
  ]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, market, marketUserId, country, relistsBlacklistItems } = req.body;

  if (relistsBlacklistItems.length === 0) {
    return res.json({ success: false, message: 'The parameter relistsBlacklistItems can\'t be empty.' });
  }

  try {
  let sql = `DELETE FROM relisting_blacklist WHERE userId=? AND marketUserId=?;`;
  const params = [userId, `${marketUserId}`];
    relistsBlacklistItems.forEach((relistsBlacklistItem) => {
      const { id, title, img } = relistsBlacklistItem;
      if (!id || !title || !img) throw Error();
      sql += "INSERT INTO relisting_blacklist (userId, itemId, itemTitle, itemImg, market, marketUserId, country) VALUES (?, ?, ?, ?, ?, ?, ?);";
      params.push(userId);
      params.push(id);
      params.push(title);
      params.push(img);
      params.push(market);
      params.push(marketUserId);
      params.push(country);
    });
    pool.query(sql, params, (err) => {
      if (err) throw err;
      return res.json({ success: true });
    });
  } catch (e) {
    res.status(400).json({ success: false, message: "Bad parameters" });
  }
};

exports.removeFromRelistBlacklist = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, [
    "userId",
    "marketUserId",
    "itemId",
  ]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, marketUserId, itemId } = req.body;

  let sql = "DELETE FROM relisting_blacklist WHERE userId=? AND marketUserId=? AND itemId=?;";
  pool.query(sql, [userId, marketUserId, itemId], (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
};

exports.getRelistBlacklistItems = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'market', 'marketUserId', 'country']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, market, marketUserId, country } = req.query;
  const sql = `SELECT userId, itemId as id, itemTitle as title, itemImg as img, market, country
       FROM relisting_blacklist WHERE userId=? AND market=? AND marketUserId=? AND country=?`;
  pool.query(sql, [userId, market, marketUserId, country], async (err, results) => {
    if (err) throw err;
    let data = results;
    if (results.length === 0) {
      return res.json({ success: true, data: [] });
    }
    return res.json({ success: true, data});
  });
}

exports.createDepopDelistFailedFile = async () => {
  const sql = `SELECT di.*, da.dpUserId FROM depop_inventory di LEFT JOIN depop_accounts da ON di.userId = da.userId WHERE da.dpUserId IS NOT NULL AND di.listedId IS NOT NULL AND di.delistStatus IS NOT NULL AND di.delistStatus NOT LIKE "%delisted:%" ORDER BY di.createdAt DESC;`;
  pool.query(sql, [], async (err, results) => {
    if (err) throw err;
    let data = [];
    _.forEach(results, item => {
      const { dpUserId, inventoryId, area, listedId, delistStatus, createdAt } = item;
      data.push({ date: createdAt, dpUserId, inventoryId, area, itemId:listedId, failedReason: delistStatus });
    })
    const delistFailedFile = utils.getDepopDelistFailedFile();
    if (await fs.exists(delistFailedFile)) {
      const oldData = await utils.readJsonFromFile(delistFailedFile, 'DP_', 'createDepopDelistFailedFile');
      data = [...data, ...oldData];
    }
    await utils.writeJsonToFile(delistFailedFile, data, 'DP_' , 'createDepopDelistFailedFile');
  });
}

exports.createPoshmarkDelistFailedFile = async () => {
  const sql = `SELECT di.*, da.pmUserId FROM poshmark_inventory di LEFT JOIN poshmark_accounts da ON di.userId = da.userId WHERE da.pmUserId IS NOT NULL AND di.listedId IS NOT NULL AND di.delistStatus IS NOT NULL AND di.delistStatus NOT LIKE "%delisted:%" ORDER BY di.createdAt DESC;`;
  pool.query(sql, [], async (err, results) => {
    if (err) throw err;
    let data = [];
    _.forEach(results, item => {
      const { pmUserId, inventoryId, area, listedId, delistStatus, createdAt } = item;
      data.push({ date: createdAt, pmUserId, inventoryId, area, itemId:listedId, failedReason: delistStatus });
    })
    const delistFailedFile = utils.getPoshmarkDelistFailedFile();
    if (await fs.exists(delistFailedFile)) {
      const oldData = await utils.readJsonFromFile(delistFailedFile, 'PM_', 'createPoshmarkDelistFailedFile');
      data = [...data, ...oldData];
    }
    await utils.writeJsonToFile(delistFailedFile, data, 'PM_' , 'createPoshmarkDelistFailedFile');
  });
}

exports.createMercariDelistFailedFile = async () => {
  const sql = `SELECT di.*, da.mcrUserId FROM mercari_inventory di LEFT JOIN mercari_accounts da ON di.userId = da.userId WHERE da.mcrUserId IS NOT NULL AND di.listedId IS NOT NULL AND di.delistStatus IS NOT NULL AND di.delistStatus NOT LIKE "%delisted:%" ORDER BY di.createdAt DESC;`;
  pool.query(sql, [], async (err, results) => {
    if (err) throw err;
    let data = [];
    _.forEach(results, item => {
      const { mcrUserId, inventoryId, area, listedId, delistStatus, createdAt } = item;
      data.push({ date: createdAt, mcrUserId, inventoryId, area, itemId:listedId, failedReason: delistStatus });
    })
    const delistFailedFile = utils.getMercariDelistFailedFile();
    if (await fs.exists(delistFailedFile)) {
      const oldData = await utils.readJsonFromFile(delistFailedFile, 'MCR_', 'createMercariDelistFailedFile');
      data = [...data, ...oldData];
    }
    await utils.writeJsonToFile(delistFailedFile, data, 'MCR_' , 'createMercariDelistFailedFile');
  });
}

exports.createEbayDelistFailedFile = async () => {
  const sql = `SELECT di.*, da.ebayUserId FROM ebay_inventory di LEFT JOIN ebay_accounts da ON di.userId = da.userId WHERE da.ebayUserId IS NOT NULL AND di.listedId IS NOT NULL AND di.delistStatus IS NOT NULL AND di.delistStatus NOT LIKE "%delisted:%" ORDER BY di.createdAt DESC;`;
  pool.query(sql, [], async (err, results) => {
    if (err) throw err;
    let data = [];
    _.forEach(results, item => {
      const { ebayUserId, inventoryId, area, listedId, delistStatus, createdAt } = item;
      data.push({ date: createdAt, ebayUserId, inventoryId, area, itemId:listedId, failedReason: delistStatus });
    })
    const delistFailedFile = utils.getEbayDelistFailedFile();
    if (await fs.exists(delistFailedFile)) {
      const oldData = await utils.readJsonFromFile(delistFailedFile, 'EB_', 'createEbayDelistFailedFile');
      data = [...data, ...oldData];
    }
    await utils.writeJsonToFile(delistFailedFile, data, 'EB_' , 'createEbayDelistFailedFile');
  });
}

exports.createGrailedDelistFailedFile = async () => {
  const sql = `SELECT di.*, da.gdUserId FROM grailed_inventory di LEFT JOIN grailed_accounts da ON di.userId = da.userId WHERE da.gdUserId IS NOT NULL AND di.listedId IS NOT NULL AND di.delistStatus IS NOT NULL AND di.delistStatus NOT LIKE "%delisted:%" ORDER BY di.createdAt DESC;`;
  pool.query(sql, [], async (err, results) => {
    if (err) throw err;
    let data = [];
    _.forEach(results, item => {
      const { gdUserId, inventoryId, area, listedId, delistStatus, createdAt } = item;
      data.push({ date: createdAt, gdUserId, inventoryId, area, itemId:listedId, failedReason: delistStatus });
    })
    const delistFailedFile = utils.getGrailedDelistFailedFile();
    if (await fs.exists(delistFailedFile)) {
      const oldData = await utils.readJsonFromFile(delistFailedFile, 'GD_', 'createGrailedDelistFailedFile');
      data = [...data, ...oldData];
    }
    await utils.writeJsonToFile(delistFailedFile, data, 'GD_' , 'createGrailedDelistFailedFile');
  });
}

exports.createVintedDelistFailedFile = async () => {
  const sql = `SELECT di.*, da.vdUserId FROM vinted_inventory di LEFT JOIN vinted_accounts da ON di.userId = da.userId WHERE da.vdUserId IS NOT NULL AND di.listedId IS NOT NULL AND di.delistStatus IS NOT NULL AND di.delistStatus NOT LIKE "%delisted:%" ORDER BY di.createdAt DESC;`;
  pool.query(sql, [], async (err, results) => {
    if (err) throw err;
    let data = [];
    _.forEach(results, item => {
      const { vdUserId, inventoryId, area, listedId, delistStatus, createdAt } = item;
      data.push({ date: createdAt, vdUserId, inventoryId, area, itemId:listedId, failedReason: delistStatus });
    })
    const delistFailedFile = utils.getVintedDelistFailedFile();
    if (await fs.exists(delistFailedFile)) {
      const oldData = await utils.readJsonFromFile(delistFailedFile, 'VD_', 'createVintedDelistFailedFile');
      data = [...data, ...oldData];
    }
    await utils.writeJsonToFile(delistFailedFile, data, 'VD_' , 'createVintedDelistFailedFile');
  });
}

exports.createEtsyDelistFailedFile = async () => {
  const sql = `SELECT di.*, da.etUserId FROM etsy_inventory di LEFT JOIN etsy_accounts da ON di.userId = da.userId WHERE da.etUserId IS NOT NULL AND di.listedId IS NOT NULL AND di.delistStatus IS NOT NULL AND di.delistStatus NOT LIKE "%delisted:%" ORDER BY di.createdAt DESC;`;
  pool.query(sql, [], async (err, results) => {
    if (err) throw err;
    let data = [];
    _.forEach(results, item => {
      const { etUserId, inventoryId, area, listedId, delistStatus, createdAt } = item;
      data.push({ date: createdAt, etUserId, inventoryId, area, itemId:listedId, failedReason: delistStatus });
    })
    const delistFailedFile = utils.getEtsyDelistFailedFile();
    if (await fs.exists(delistFailedFile)) {
      const oldData = await utils.readJsonFromFile(delistFailedFile, 'ET_', 'createEtsyDelistFailedFile');
      data = [...data, ...oldData];
    }
    await utils.writeJsonToFile(delistFailedFile, data, 'ET_' , 'createEtsyDelistFailedFile');
  });
}

exports.createWhatnotDelistFailedFile = async () => {
  const sql = `SELECT di.*, da.wnUserId FROM whatnot_inventory di LEFT JOIN whatnot_accounts da ON di.userId = da.userId WHERE da.wnUserId IS NOT NULL AND di.listedId IS NOT NULL AND di.delistStatus IS NOT NULL AND di.delistStatus NOT LIKE "%delisted:%" ORDER BY di.createdAt DESC;`;
  pool.query(sql, [], async (err, results) => {
    if (err) throw err;
    let data = [];
    _.forEach(results, item => {
      const { wnUserId, inventoryId, area, listedId, delistStatus, createdAt } = item;
      data.push({ date: createdAt, wnUserId, inventoryId, area, itemId:listedId, failedReason: delistStatus });
    })
    const delistFailedFile = utils.getWhatnotDelistFailedFile();
    if (await fs.exists(delistFailedFile)) {
      const oldData = await utils.readJsonFromFile(delistFailedFile, 'ET_', 'createWhatnotDelistFailedFile');
      data = [...data, ...oldData];
    }
    await utils.writeJsonToFile(delistFailedFile, data, 'ET_' , 'createWhatnotDelistFailedFile');
  });
}

exports.pingUserToRemoveListedItem = async (userId, inventId) => {
  const socket = (typeof userId === 'string' || typeof userId === 'number') ? utils.getSocketByUserId(userId) : userId;
  if (socket) {
    socket.emit('remove', { inventId });
  }

  let sql = 'DELETE FROM listing_schedule WHERE inventoryId=?';
  await promisePool.query(sql, [inventId]);
}

let scheduledListingJobs = new Map();

const cancelScheduledJob = (inventId) => {
  const cancelJob = scheduledListingJobs.get(inventId);
  if (cancelJob) {
    console.log("======= cancel job:", inventId);
    cancelJob.cancel();
    scheduledListingJobs.delete(inventId);
  }
}

const addScheduledListingPublishLog = async (inventId, userId, targetMarket, successMarket, failedMarkets, photos, thumbnails, title) => {
  //if inventoryId is exist publish_logs table, remove it
  let sql = 'DELETE FROM publish_logs WHERE inventoryId=?';
  await promisePool.query(sql, [inventId]);

  //add new log
  photos = _.uniq(_.compact(_.split(photos, ',')));
  thumbnails = _.uniq(_.compact(_.split(thumbnails, ',')));
  const imgKey = thumbnails[0] ?? photos[0];
  const s3Key = process.env.SERVER_ID + '/prod/inventory/' + inventId + '/' + imgKey
  sql = 'INSERT INTO publish_logs (userId, inventoryId, title, imgKey, isPublishing, targetMarkets, successMarkets, failedMarkets, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
  const queryParams = [userId, inventId, title, s3Key, 0, JSON.stringify(targetMarket), JSON.stringify(successMarket), JSON.stringify(failedMarkets), Math.floor(Date.now() / 1000)];
  await promisePool.query(sql, queryParams);
  return;
}

exports.runScheduledListing = async (inventId) => {
  cancelScheduledJob(inventId);
  let sql = 'SELECT userId, payload, timeToList, availableMarket FROM listing_schedule WHERE inventoryId=?';
  const [results] = await promisePool.query(sql, [inventId]);
  if (results.length === 0) {
    return;
  }
  let { userId, payload, timeToList, availableMarket } = results[0];
  availableMarket = JSON.parse(availableMarket);
  payload = JSON.parse(payload);
  let selectedAssetByMarket = payload.selectedAssetByMarket;
  sql = 'SELECT incompleteMarkets, title, photos, thumbnails FROM inventory WHERE id=?';
  const [inventoryResults] = await promisePool.query(sql, [inventId])

  let { incompleteMarkets, title, photos, thumbnails } = inventoryResults[0] || {};

  incompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];

  let fileNames = selectedAssetByMarket.default

  if (new Date(timeToList) < new Date()) {
    const randomMinutes = Math.floor(Math.random() * 5) + 1;
    timeToList = new Date(new Date().getTime() + randomMinutes * 60000);
    sql = 'UPDATE listing_schedule SET timeToList=? WHERE inventoryId=?';
    await promisePool.query(sql, [timeToList, inventId]);
  }

  let failedMarkets = [];
  let failedMarketWithReason = [];
  let successMarkets = [];

  const job = schedule.scheduleJob(new Date(timeToList), async () => {

    for (const market of incompleteMarkets) {
      const [marketName, area] = _.split(market, '_');
      if (selectedAssetByMarket[market]) {
        fileNames = selectedAssetByMarket[market];
      }

      if (marketName === MARKETS.poshmark) {
        try {
          if (!payload[market]) {
            continue;
          }
          let { params } = payload[market];
          params = { ...params, assets: fileNames };
          await poshmarkAPIs.publishOnPoshmark(params)
          successMarkets.push(market);
        } catch (e) {
          console.error("======= poshmark error:", e);
          failedMarketWithReason.push({ market: market, reason: e.message });
          failedMarkets.push(market)
        }
      } else if (marketName === MARKETS.mercari) {
        try {
          if (!payload[market]) {
            continue;
          }
          let { params } = payload[market];
          params = { ...params, assets: fileNames };
          await mercariAPIs.publishOnMercari(params)
          successMarkets.push(market);
        } catch (e) {
          failedMarketWithReason.push({ market: market, reason: e.message });
          failedMarkets.push(market);
        }
      } else if (marketName === MARKETS.grailed) {
        try {
          if (!payload[market]) {
            continue;
          }
          let { params } = payload[market];
          params = { ...params, assets: fileNames };
          await grailedAPIs.publishOnGrailed(params)
          successMarkets.push(market);
        } catch (error) {
          console.error("======= grailed error:", error);
          failedMarketWithReason.push({ market: market, reason: error.message });
          failedMarkets.push(market);
        }
      } else if (marketName === MARKETS.depop) {
        try {
          if (!payload[market]) {
            continue;
          }
          let { params } = payload[market];
          params = { ...params, assets: fileNames };
          await depopAPIs.publishOnDepop(params)
          successMarkets.push(market);
        } catch (error) {
          console.error("======= depop error:", error);
          failedMarketWithReason.push({ market: market, reason: error.message });
          failedMarkets.push(market);
        }
      } else if (marketName === MARKETS.ebay) {
        try {
          if (!payload[market]) {
            continue;
          }
          let { params } = payload[market];
          params = { ...params, assets: fileNames };
          const pubRes = await ebayAPIs.publishOnEbayTraditional(params);
          const { success, message } = pubRes;
          if (success) {
            successMarkets.push(market);
          } else {
            failedMarketWithReason.push({ market: market, reason: message });
            failedMarkets.push(market);
          }
        } catch (error) {
          console.error("======= ebay error:", error);
          failedMarketWithReason.push({ market: market, reason: error.message });
          failedMarkets.push(marketName);
        }
      // } else if (marketName === MARKETS_NOT_SUPPORT.vinted) {
      //   try {
      //     if (!payload[market]) {
      //       continue;
      //     }
      //     let { params } = payload[market];
      //     params = { ...params, assets: fileNames };
      //     await vintedAPIs.publishOnVinted(params)
      //     successMarkets.push(market);
      //   } catch (error) {
      //     console.error("======= vinted error:", error);
      //     failedMarketWithReason.push({ market: market, reason: error.message });
      //     failedMarkets.push(market);
      //   }
      } else if (marketName === MARKETS.etsy) {
        try {
          if (!payload[market]) {
            continue;
          }
          let { params } = payload[market];
          params = { ...params, assets: fileNames };
          await etsyAPIs.publishOnEtsy(params)
          successMarkets.push(market);
        } catch (error) {
          console.error("======= etsy error:", error);
          failedMarketWithReason.push({ market: market, reason: error.message });
          failedMarkets.push(market);
        }
      // } else if (marketName === MARKETS_NOT_SUPPORT.shopify) {
      //   try {
      //     if (!payload[market]) {
      //       continue;
      //     }
      //     let { params } = payload[market];
      //     params = { ...params, assets: fileNames };
      //     await shopifyAPIs.publishOnShopify(params)
      //     successMarkets.push(market);
      //   } catch (error) {
      //     console.error("======= shopify error:", error);
      //     failedMarketWithReason.push({ market: market, reason: error.message });
      //     failedMarkets.push(market);
      //   }
      } else if (marketName === MARKETS.whatnot) {
        try {
          if (!payload[market]) {
            continue;
          }
          let { params } = payload[market];
          params = { ...params, assets: fileNames };
          await whatnotAPIs.publishOnWhatnot(params)
          successMarkets.push(market);
        } catch (error) {
          console.error("======= whatnot error:", error);
          failedMarketWithReason.push({ market: market, reason: error.message });
          failedMarkets.push(market);
        }
      } else {
        failedMarketWithReason.push({ market: market, reason: "Invalid market" });
        failedMarkets.push(market);
      }
    }

    let message = `${title} \n`;

    if (successMarkets.length > 0) {
      message += "Successfully listed on " + successMarkets.join(", ") + ". \n";
    }

    if (failedMarkets.length > 0) {
      message += "Failed to list on " + failedMarkets.join(", ") + ". ";
    }

    console.log("======= scheduled listing message:", message);

    const notifPromise = utils.sendFCM(userId, 'Scheduled Listing Notification', message);
    
    const pingPromise = this.pingUserToRemoveListedItem(userId, inventId);
    
    const addLogPromise = addScheduledListingPublishLog(
      inventId,userId, availableMarket, successMarkets, failedMarketWithReason, photos, thumbnails, title
    )

    await Promise.all([notifPromise, pingPromise, addLogPromise]);
  })

  scheduledListingJobs.set(inventId, job);
  return;
}

exports.saveListingSchedule = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, [
    "userId",
    "inventoryId",
    "payload",
    "timeToList",
    "availableMarket",
  ]);

  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  let { userId, inventoryId, payload, timeToList, availableMarket} = req.body;

  timeToList = new Date(timeToList);

  const minGap = 10 * 60 * 1000; // 10 minutes in ms
  
  // Loop until no duplicate time for this user
  let hasConflict = true;
  while (hasConflict) {
    const [conflicts] = await promisePool.query(
      'SELECT id FROM listing_schedule WHERE userId=? AND timeToList=?',
      [userId, timeToList]
    );

    if (conflicts.length > 0) {
      // If there's already a listing at the same time, push 10 min forward
      timeToList = new Date(timeToList.getTime() + minGap);
    } else {
      hasConflict = false;
    }
  }

  let sql = 'SELECT * FROM listing_schedule WHERE userId=? AND inventoryId=?';

  const [results] = await promisePool.query(sql, [userId, inventoryId]);

  if (results.length > 0) {
    sql = 'UPDATE listing_schedule SET payload=?, timeToList=?, availableMarket=? WHERE userId=? AND inventoryId=?';
    await promisePool.query(sql, [JSON.stringify(payload), timeToList, JSON.stringify(availableMarket), userId, inventoryId]);
  } else {
    sql = 'INSERT INTO listing_schedule (userId, inventoryId, payload, timeToList, availableMarket) VALUES (?, ?, ?, ?, ?)';
    await promisePool.query(sql, [userId, inventoryId, JSON.stringify(payload), timeToList, JSON.stringify(availableMarket)]);
  }

  this.runScheduledListing(inventoryId);

  return res.json({ success: true });
}

exports.removeListingSchedule = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ["inventoryId"]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { inventoryId } = req.body;

  const sql = 'DELETE FROM listing_schedule WHERE inventoryId=?';

  await promisePool.query(sql, [inventoryId]);

  schedule.cancelJob(inventoryId);

  return res.json({ success: true });
}

exports.updateTimeListingSchedule = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ["inventoryId", "timeToList"]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  let { timeToList, inventoryId } = req.body;

  timeToList = new Date(timeToList);

  const sql = 'UPDATE listing_schedule SET timeToList=? WHERE inventoryId=?';

  await promisePool.query(sql, [timeToList, inventoryId]);

  this.runScheduledListing(inventoryId);

  return res.json({ success: true });
}

exports.getTimeListingScheduleRecords = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ["userId"]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { userId } = req.query;

  const sql = 'SELECT inventoryId, timeToList  FROM listing_schedule WHERE userId=?';

  const [results] = await promisePool.query(sql, [userId]);

  return res.json({ success: true, data: results });
}

exports.uploadImagesForSmartFilling = async (req, res) => {
  const form = new multiparty.Form();
  form.parse(req, async (err, fields, files) => {
    if (err) return res.status(400).json({ success: false, message: err.message });
    const s3Keys = fields.s3Keys;
    if (!files.file?.length && s3Keys.length === 0) return res.status(400).json({ success: false, message: "File data is required" });
    let inventoryId = fields.inventoryId?.[0];
    if (!inventoryId) {
      inventoryId = utils.makeId(8);
    }
    
    const parentDir = 'public/assets/inventory/' + inventoryId;
    await fs.ensureDir(parentDir);

    let filePaths = await Bluebird.map(_.concat(files.file, s3Keys), async (file) => {
      try {
        if (file.originalFilename) {
          const moveToPath = parentDir + '/' + file.originalFilename;
          await fs.rename(file.path, moveToPath)
          return moveToPath;
        } else {
          const signedUrl = await utils.getS3SignedUrl(file);
          const fileName = utils.makeId(8) + ".jpg";
          await utils.downloadFile(signedUrl, parentDir, fileName);
          const filePath = parentDir + "/" + fileName;
          const resizedFilePath = filePath.replace(".jpg", "_resized.webp");
          await sharp(filePath).resize(360).toFormat('webp').toFile(resizedFilePath)
          fs.rm(filePath);
          return resizedFilePath;
        }
      } catch (e) {
        return null;
      }
    }, { concurrency: 10 });
    filePaths = _.compact(filePaths);

    return res.json({ success: true, data: { filePaths, parentDir } })
  })
}

exports.deleteImagesForSmartFilling = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['dir'])
  if (!validateResp.success) return res.status(400).json(validateResp);
  const { dir } = req.body;
  if (await fs.exists(dir)) {
    fs.rm(dir, { recursive: true })
  }
  return res.json({ success: true })
}

exports.getCurAutomatingActivity = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'market']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  const { userId, market, ebayUserId, dpUserId, wnUserId } = req.query;
  let sql, queryParams;
  if (market === MARKETS.mercari) {
    sql = 'SELECT name FROM mercari_accounts WHERE userId=?';
    const [resultsAccount] = await promisePool.query(sql, [userId]);
    if (resultsAccount.length === 0) {
      return res.status(400).json({ success: false, message: "Please link your Mercari account to get OTL settings." });
    }
    const mercariName = resultsAccount[0].name;
    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.mercari, mercariName)
    if (!isEnabled) {
      return res.json({ success: true, data: { status: 'active', currentActivityTxt: 'Mercari Automation is disabled' } });
    }
    sql = 'SELECT enabled FROM mercari_otl_settings WHERE userId=?'
    queryParams = [userId];
  } else if (market === MARKETS.ebay) {
    sql = 'SELECT ebayUsername FROM ebay_accounts WHERE userId=?';
    const [resultsAccount] = await promisePool.query(sql, [userId]);
    if (resultsAccount.length === 0) {
      return res.status(400).json({ success: false, message: "Please link your eBay account to get OTL settings." });
    }
    const ebayUsername = resultsAccount[0].ebayUsername;
    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.ebay, ebayUsername)
    if (!isEnabled) {
      return res.json({ success: true, data: { status: 'active', currentActivityTxt: 'eBay Automation is disabled' } });
    }
    sql = 'SELECT enabled FROM ebay_otl_settings WHERE ebayUserId=?'
    queryParams = [ebayUserId]
  } else if (market === MARKETS.depop) {
    sql = 'SELECT username FROM depop_accounts WHERE dpUserId=?';
    const [resultsAccount] = await promisePool.query(sql, [dpUserId]);
    if (resultsAccount.length === 0) {
      return res.status(400).json({ success: false, message: "Please link your Depop account to get OTL settings." });
    }
    const depopUsername = resultsAccount[0].username;
    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.depop, depopUsername)
    if (!isEnabled) {
      return res.json({ success: true, data: { status: 'active', currentActivityTxt: 'Depop Automation is disabled' } });
    }
    sql = 'SELECT enabled FROM depop_otl_settings WHERE dpUserId=?'
    queryParams = [dpUserId]
  } else if (market === MARKETS.whatnot) {
    sql = 'SELECT wnUsername FROM whatnot_accounts WHERE userId=?';
    const [resultsAccount] = await promisePool.query(sql, [userId]);
    if (resultsAccount.length === 0) {
      return res.status(400).json({ success: false, message: "Please link your Whatnot account to get Automation settings." });
    }
    const wnUsername = resultsAccount[0].wnUsername;
    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.whatnot, wnUsername)
    if (!isEnabled) {
      return res.json({ success: true, data: { status: 'active', currentActivityTxt: 'Whatnot Automation is disabled' } });
    }
    sql = 'SELECT follow FROM whatnot_automation_settings WHERE wnUserId=?'
    queryParams = [wnUserId];
    const [results] = await promisePool.query(sql, queryParams);
    const enabled = results[0]?.follow;
    const currentActivityTxt = enabled ? "Follow" : "Nothing. It's just sitting there."
    return res.json({ success: true, data: { status: 'active', currentActivityTxt } });
  }
  
  if (!sql) return res.json({ success: true, data: { status: 'inactive', currentActivityTxt: "Nothing. It's just sitting there." } });
  
  const [results] = await promisePool.query(sql, queryParams);
  const enabled = results[0]?.enabled;
  const currentActivityTxt = enabled ? "Sending Offers to Likers" : "Nothing. It's just sitting there."
  return res.json({ success: true, data: { status: 'active', currentActivityTxt } });
}

exports.updateLocalTimezone = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  const { userId, timezone } = req.body;
  if (!timezone) return res.json({ success: false });
  const sql = 'UPDATE users SET timezone=? WHERE id=?'
  await promisePool.query(sql, [timezone, userId]);
  return res.json({ success: true });
}

exports.getAllPausedAccounts = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'market']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  let { userId, market } = req.query;
  try {
    userId = Number(userId);
    const allPauseAccounts = await utils.getAllPausedAccounts(userId, market)
    let safeData = utils.pausedAccountSafetyFilter(market, allPauseAccounts)
    return res.json({ success: true, data: safeData });
  } catch (error) {
    let message = error.message
    if (error?.response?.data?.message) {
      message = error.response.data.message
    }
    return res.status(400).json({ success: false, message });
  }
}

exports.getStatusMarketAutomation = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'username', 'market']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  let { userId, market, username } = req.query;
  try {
    let status = await utils.getStatusAutomation(userId, market, username)
    return res.json({ success: true, data: status });
  } catch (error) {
    let message = error.message
    if (error?.response?.data?.message) {
      message = error.response.data.message
    }
    return res.status(400).json({ success: false, message });
  }
}

exports.updateStatusMarketAutomation = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'market', 'username', 'status']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  let { userId, market, username, status } = req.body;
  try {
    await utils.updateStatusAutomation(userId, market, username, status)
    return res.json({ success: true });
  } catch (error) {
    let message = error.message
    if (error?.response?.data?.message) {
      message = error.response.data.message
    }
    return res.status(400).json({ success: false, message });
  }
}

//-------------------------------- ADMIN PANEL API START -------------------------------//

exports.getCountryData = async (req, res) => {
  try {
    const poshmarkQuery = `
      SELECT 
        pa.area AS country,
        COUNT(pa.area) AS market_country_count,
        COUNT(pa.id) AS total_user,
        (
          SELECT COUNT(DISTINCT pas.id)
          FROM poshmark_accounts pas
          LEFT JOIN users u ON pas.userId = u.id
          WHERE EXISTS (
            SELECT * 
            FROM subscriptions s 
            WHERE u.id = s.userId AND u.isTrial = 0
          )
          AND CONVERT(u.country USING utf8mb4) = CONVERT(pa.area USING utf8mb4)
        ) AS subs_user,
        (
          SELECT COUNT(ps_inv.inventoryId)
          FROM poshmark_inventory ps_inv
          LEFT JOIN users u ON ps_inv.userId = u.id
          WHERE CONVERT(ps_inv.area USING utf8mb4) = CONVERT(pa.area USING utf8mb4)
        ) AS inv_count
      FROM poshmark_accounts pa
      GROUP BY pa.area
    `;

    const depopQuery = `
      SELECT 
        da.country,
        COUNT(da.country) AS market_country_count,
        COUNT(da.id) AS total_user,
        (
          SELECT COUNT(DISTINCT das.id)
          FROM depop_accounts das
          LEFT JOIN users u ON das.userId = u.id
          WHERE EXISTS (
            SELECT * 
            FROM subscriptions s 
            WHERE u.id = s.userId AND u.isTrial = 0
          )
          AND CONVERT(u.country USING utf8mb4) = CONVERT(da.country USING utf8mb4)
        ) AS subs_user,
        (
          SELECT COUNT(dp_inv.inventoryId)
          FROM depop_inventory dp_inv
          LEFT JOIN users u ON dp_inv.userId = u.id
          WHERE CONVERT(dp_inv.area USING utf8mb4) = CONVERT(da.country USING utf8mb4)
        ) AS inv_count
      FROM depop_accounts da
      GROUP BY da.country
    `;

    const vintedQuery = `
      SELECT 
        va.country,
        COUNT(va.country) AS market_country_count,
        COUNT(va.id) AS total_user,
        (
          SELECT COUNT(DISTINCT vas.id)
          FROM vinted_accounts vas
          LEFT JOIN users u ON vas.userId = u.id
          WHERE EXISTS (
            SELECT * 
            FROM subscriptions s 
            WHERE u.id = s.userId AND u.isTrial = 0
          )
          AND CONVERT(u.country USING utf8mb4) = CONVERT(va.country USING utf8mb4)
        ) AS subs_user,
        (
          SELECT COUNT(vn_inv.inventoryId)
          FROM vinted_inventory vn_inv
          LEFT JOIN users u ON vn_inv.userId = u.id
          WHERE CONVERT(vn_inv.area USING utf8mb4) = CONVERT(va.country USING utf8mb4)
        ) AS inv_count
      FROM vinted_accounts va
      GROUP BY va.country
    `;

    const etsyQuery = `
      SELECT 
        ea.country,
        COUNT(ea.country) AS market_country_count,
        COUNT(ea.id) AS total_user,
        (
          SELECT COUNT(DISTINCT eas.id)
          FROM etsy_accounts eas
          LEFT JOIN users u ON eas.userId = u.id
          WHERE EXISTS (
            SELECT * 
            FROM subscriptions s 
            WHERE u.id = s.userId AND u.isTrial = 0
          )
          AND CONVERT(u.country USING utf8mb4) = CONVERT(ea.country USING utf8mb4)
        ) AS subs_user,
        (
          SELECT COUNT(eb_inv.inventoryId)
          FROM etsy_inventory eb_inv
          LEFT JOIN users u ON eb_inv.userId = u.id
          WHERE CONVERT(eb_inv.area USING utf8mb4) = CONVERT(ea.country USING utf8mb4)
        ) AS inv_count
      FROM etsy_accounts ea
      GROUP BY ea.country
    `;

    const grailedQuery = `
      SELECT 
        ea.country,
        COUNT(ea.country) AS market_country_count,
        COUNT(ea.id) AS total_user,
        (
          SELECT COUNT(DISTINCT eas.id)
          FROM grailed_accounts eas
          LEFT JOIN users u ON eas.userId = u.id
          WHERE EXISTS (
            SELECT * 
            FROM subscriptions s 
            WHERE u.id = s.userId AND u.isTrial = 0
          )
          AND CONVERT(u.country USING utf8mb4) = CONVERT(ea.country USING utf8mb4)
        ) AS subs_user,
        (
          SELECT COUNT(eb_inv.inventoryId)
          FROM grailed_inventory eb_inv
          LEFT JOIN users u ON eb_inv.userId = u.id
          WHERE CONVERT(eb_inv.area USING utf8mb4) = CONVERT(ea.country USING utf8mb4)
        ) AS inv_count
      FROM grailed_accounts ea
      GROUP BY ea.country
    `;

    const [poshamrkdata, depopdata, vinteddata, etsydata, graileddata] = await Promise.all([
      promisePool.query(poshmarkQuery),
      promisePool.query(depopQuery),
      promisePool.query(vintedQuery),
      promisePool.query(etsyQuery),
      promisePool.query(grailedQuery)
    ]);

    return res.status(200).json({ 
      success: true, 
      data: {
        poshmark: poshamrkdata[0],
        depop: depopdata[0],
        vinted: vinteddata[0],
        etsy: etsydata[0],
        grailed: graileddata[0]
      } 
    });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getCreditInfo = async (req, res) => {
  try {
    let sql, queryParams;
    if (req.query?.userId) {
      sql = 'SELECT u.username, ci.* FROM credit_Infro as ci INNER JOIN users as u ON ci.user_id_credit=u.id WHERE u.id=?'
      queryParams = [req.query.userId];
    } else {
      sql = 'SELECT u.username, ci.* FROM credit_Infro as ci INNER JOIN users as u ON ci.user_id_credit=u.id'
      queryParams = [];
    }
    const [results] = await promisePool.query(sql, queryParams);
    return res.status(200).json({ success: true, data: results });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getCreditLogs = async (req, res) => {
  try {
    let sql, queryParams;
    if (req.query?.userId) {
      sql = 'SELECT u.username, cl.* FROM credit_logs as cl INNER JOIN users as u ON cl.user_id_logs=u.id WHERE u.id=?'
      queryParams = [req.query.userId];
    } else {
      sql = 'SELECT u.username, cl.* FROM credit_logs as cl INNER JOIN users as u ON cl.user_id_logs=u.id'
      queryParams = [];
    }
    const [results] = await promisePool.query(sql, queryParams); 
    return res.json({ success: true, data: results });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getTrialCounts = async (req, res) => {
  try {
    const usersQuery = "SELECT COUNT(*) AS totalCount, SUM(isTrial) AS trialsCount FROM users";
    const subscriptionsQuery = "SELECT subscriptionType, COUNT(*) AS count, SUM(IF(`status` = 'cancelled', 1, 0)) AS cancelledCount FROM subscriptions GROUP BY subscriptionType";
    const subscriptionsTodayQuery = "SELECT subscriptionType, COUNT(*) AS count, SUM(IF(`status` = 'cancelled', 1, 0)) AS cancelledCount FROM subscriptions WHERE createdAt > CURDATE() GROUP BY subscriptionType";

    const [
      [usersData],
      [subscriptionsData],
      [subscriptionsTodayData]
    ] = await Promise.all([
      promisePool.query(usersQuery),
      promisePool.query(subscriptionsQuery),
      promisePool.query(subscriptionsTodayQuery)
    ]);

    return res.json({ 
      success: true, 
      data: {
        users: usersData,
        subscriptions: subscriptionsData,
        subscriptionsToday: subscriptionsTodayData
      }
    });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getOverviewData = async (req, res) => {
  try {
    const selectTodayInv = `SELECT COUNT(inv.id) as total_today_inv FROM inventory inv WHERE inv.createdAt > CURDate();`;
    const selectTodaySubsInv = `SELECT COUNT(inv.id) as today_subs_inv FROM inventory inv INNER JOIN subscriptions sub ON sub.userId = inv.userId WHERE inv.createdAt > curDate(); `;
    const selectInv=`SELECT COUNT(id) as total_inv FROM inventory`;
    const selectSubsInv=`SELECT COUNT(inv.id) as total_subs_inv FROM inventory inv INNER JOIN subscriptions sub ON sub.userId = inv.userId ; `;

    const [invData]=await promisePool.execute(selectInv);
    const [subsInvData]=await promisePool.execute(selectSubsInv);
    const [todayInv]=await promisePool.execute(selectTodayInv);
    const [todaySubsInv]=await promisePool.execute(selectTodaySubsInv);

    return res.status(200).json({success: true, inv_data:invData, subs_inv_data:subsInvData, today_inv:todayInv, today_subs_inv:todaySubsInv});
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getFailedDelists = async (req, res) => {
  try {
    const { search, dateFrom, dateTo, serverUrl } = req.query;

    let filter = "";
    const queryParams = [];

    if (search) {
      filter += ` AND (b.email LIKE ? OR b.fullName LIKE ? OR a.title LIKE ? OR a.delistFailedMarkets LIKE ? OR a.id LIKE ?)`;
      queryParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
    }

    if (dateFrom) {
      filter += ` AND a.soldDate >= CAST(? as DATE)`;
      queryParams.push(dateFrom);
    }

    if (dateTo) {
      filter += ` AND a.soldDate <= CAST(? as DATE)`;
      queryParams.push(dateTo);
    }

    const logsQuery = `SELECT a.id as inventoryId, a.userId, a.thumbnails, a.title, a.delistFailedMarkets, DATE_FORMAT(a.soldDate, '%Y-%m-%d %h:%i %p') as soldDate, b.email, b.fullName, '${serverUrl}' as server 
      FROM inventory a INNER JOIN users b ON b.id = a.userId
      WHERE a.delistFailedMarkets is not null AND a.delistFailedMarkets != '[]'${filter}
      ORDER BY a.soldDate DESC;`;

    const [results] = await promisePool.query(logsQuery, queryParams);
    return res.status(200).json({success: true, data: results});
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getFirstSubscriptions = async (req, res) => {
  try {
    const { limit = 10, offset = 0, dateFrom, dateTo } = req.query;

    let whereClause = `WHERE TRUE `;

    const queryValues = [];

    if (dateFrom) {
      whereClause += ` AND UNIX_TIMESTAMP(T.createdAt) >= ? `;
      queryValues.push(dateFrom);
    }

    if (dateTo) {
      whereClause += ` AND UNIX_TIMESTAMP(T.createdAt) < ? `;
      queryValues.push(dateTo);
    }

    const queryMain = `WITH T AS (WITH rankedSubscriptions AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY userId ORDER BY createdAt ASC) AS row_num
      FROM subscriptions WHERE status = 'active'
    )
    SELECT * from rankedSubscriptions WHERE row_num = 1)
    SELECT users.id, users.email, users.fullName, T.customerId, T.amountPaid, T.subscriptionType, T.createdAt
    FROM T LEFT JOIN users ON users.id = T.userId ${whereClause}`;

    const sqlCount = `SELECT COUNT(*) AS total, SUM(TTT.amountPaid) as totalSum FROM (${queryMain}) AS TTT`;

    const [resultsCount] = await promisePool.execute(sqlCount, queryValues);

    const sqlData = `${queryMain} LIMIT ${Number(limit)} OFFSET ${Number(offset)}`;

    const [results] = await promisePool.execute(sqlData, queryValues);

    return res.status(200).json({ success: true, total: resultsCount[0].total, sum: resultsCount[0].totalSum, data: results });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getUserInventoryData = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  try {
    const { userId } = req.query;
    let sql = `SELECT 
        inv.id,inv.title,inv.status,inv.importFrom,inv.createdAt,
        k_inv.area as kidizen_area,
        p_inv.area as poshmark_area,
        d_inv.area as depop_area,
        d_inv.area as depopSlug_area,
        e_inv.area as ebay_area,
        g_inv.area as grailed_area,
        m_inv.area as mercari_area,
        k_inv.listedId as kidizen,
        p_inv.listedId as poshmark,
        d_inv.listedId as depop,
        d_inv.depopSlug as depopSlug,
        e_inv.listedId as ebay,
        g_inv.listedId as grailed,
        m_inv.listedId as mercari
        from inventory inv
        left join kidizen_inventory k_inv on inv.id =  k_inv.inventoryId
        left join poshmark_inventory p_inv on inv.id = p_inv.inventoryId
        left join depop_inventory d_inv on inv.id = d_inv.inventoryId
        left join ebay_inventory e_inv on inv.id = e_inv.inventoryId
        left join grailed_inventory g_inv on inv.id = g_inv.inventoryId
        left join mercari_inventory m_inv on inv.id = m_inv.inventoryId
        WHERE inv.userId = ? order by inv.createdAt desc`;

    const [results] = await promisePool.execute(sql, [userId]);
    return res.status(200).json({ success: true, data: results });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getLinkedTrialUser = async (req, res) => {
  try {
    const sql =`SELECT COUNT(DISTINCT i.userId) AS unique_user_count 
    FROM inventory i
    WHERE i.userId IN (
        SELECT u.id
        FROM users u
        WHERE u.isTrial = 1
    )`
    const [results]=await promisePool.execute(sql);
    return res.status(200).json({ success: true, data: results });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getUserRelistingLogs = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  try {
    const { userId } = req.query;
    const sql = "SELECT * FROM relisting_logs WHERE userId = ? ORDER by createdAt DESC"
    const [results]=await promisePool.execute(sql, [userId]);
    return res.status(200).json({ success: true, data: results });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getUserListsSubs = async (req, res) => {
  try {
    const subscriptionsQuery = "SELECT subscriptionType, status, endAt, amountPaid, createdAt, cancelledAt FROM subscriptions";
    const subscriptionsTodayQuery = "SELECT subscriptionType, status, endAt, amountPaid, createdAt, cancelledAt FROM subscriptions WHERE createdAt > CURDATE()";
    const depopUserQuery = "SELECT userId AS depop_user_id, username AS dpUsername FROM depop_accounts";
    const ebayUserQuery = "SELECT userId AS ebay_user_id, ebayUsername FROM ebay_accounts";
    const grailedUserQuery = "SELECT userId AS grailed_user_id, gdUsername FROM grailed_accounts";
    const kidizenUserQuery = "SELECT userId AS kidizen_user_id, username AS kdUsername FROM kidizen_accounts";
    const mercariUserQuery = "SELECT userId AS mercari_user_id, name AS mrUsername FROM mercari_accounts";
    const poshmarkUserQuery = "SELECT userId AS poshmark_user_id, username AS psUsername FROM poshmark_accounts";
    const vintedUserQuery = "SELECT userId AS vinted_user_id, vdUsername FROM vinted_accounts";

    const [
      subsData,
      subsToday,
      depopData,
      ebayData,
      grailedData,
      kidizenData,
      mercariData,
      poshmarkData,
      vintedData
    ] = await Promise.all([
      promisePool.execute(subscriptionsQuery),
      promisePool.execute(subscriptionsTodayQuery),
      promisePool.execute(depopUserQuery),
      promisePool.execute(ebayUserQuery),
      promisePool.execute(grailedUserQuery),
      promisePool.execute(kidizenUserQuery),
      promisePool.execute(mercariUserQuery),
      promisePool.execute(poshmarkUserQuery),
      promisePool.execute(vintedUserQuery)
    ]);

    return res.status(200).json({
      success: true,
      data: {
        subscriptions: subsData[0],
        subscriptionsToday: subsToday[0],
        depopUsers: depopData[0],
        ebayUsers: ebayData[0],
        grailedUsers: grailedData[0],
        kidizenUsers: kidizenData[0],
        mercariUsers: mercariData[0],
        poshmarkUsers: poshmarkData[0],
        vintedUsers: vintedData[0]
      }
    });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getSpecificUserInfo = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    let { userId , email } = req.query;
    //get the userID by geting the email
    if (email) {
      console.log("Fetching user ID for email:", email);
      const getUserIdQuery = `SELECT id FROM users WHERE email = ?`;
      const [userData] = await promisePool.execute(getUserIdQuery, [email]);
      if (userData.length === 0) {
        return res.status(400).json({ success: false, message: "User not found with the provided email." });
      }
      console.log("Found user ID:", userData[0].id);
      userId = userData[0].id;
    }
    const query = `SELECT u.id, u.username, u.password,u.email,u.referralCode,u.credits,u.usedCount,u.totalCount,u.isTrial,u.isTester,u.isSideKickUser,u.relistingCount,u.fcmToken,u.confirmed,s.id as subs_Id,s.amountPaid,s.endAt, s.status, s.subscriptionType, s.cancelledAt, u.mgUsedCount, u.mgTotalCount, u.commissionType, u.affiliateType, u.paidConversionRate, u.affiliateDiscountRate from users u left join subscriptions s on u.id = s.userId where u.id = ?`;
    const total_inv = `select count(inv.id) as total_inv from inventory inv where inv.userId= ?`
    const total_sold_inv = `select count(inv.id) as total_sold from inventory inv where inv.userId= ? && inv.status = 'sold' `
    const total_drafted_inv = `select count(inv.id) as total_draft from inventory inv where inv.userId= ? && inv.status = 'draft' `
    const total_active_inv = `select count(inv.id) as total_active from inventory inv where inv.userId= ? && inv.status = 'active' `
    const today_sold_inv = `select count(inv.id) as today_sold from inventory inv where inv.userId= ? && inv.status = 'sold' && inv.createdAt > curdate() `
    const logs_query = `SELECT pl.id,pl.userId,u.username,pl.inventoryId,pl.imgKey,pl.isPublishing,pl.targetMarkets, pl.successMarkets,pl.failedMarkets,pl.createdAt,pl.finishedAt FROM publish_logs pl inner join users u on pl.userId = u.id  where pl.failedMarkets != '[]' and pl.userId= ?  order by userId asc ;`

    const [total_inv_data] = await promisePool.execute(total_inv, [userId]);
    const [total_sold_inv_data] = await promisePool.execute(total_sold_inv, [userId]);
    const [today_sold_inv_data] = await promisePool.execute(today_sold_inv, [userId]);
    const [total_drafted_inv_data] = await promisePool.execute(total_drafted_inv, [userId]);
    const [total_active_inv_data] = await promisePool.execute(total_active_inv, [userId]);  
    const [data] = await promisePool.execute(query, [userId]);
    const [logs_data] = await promisePool.execute(logs_query, [userId]);

    return res.status(200).json({ success: true, data: {
      total_inv_data,
      total_sold_inv_data,
      today_sold_inv_data,
      total_drafted_inv_data,
      total_active_inv_data,
      data,
      logs_data
    } });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}


exports.getRelistLogsStats = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) return res.status(400).json(validateResp); 
  try {
    const { userId } = req.query;
    const sql = "SELECT count(createdAt) as total_relisting, (count(createdAt)-Count(error)) as successfull_relist ,Count(error) as unsuccessfull_relist, date(createdAt) as log_date FROM relisting_logs WHERE createdAt > CURDATE()- INTERVAL 7 DAY AND userId = ? GROUP BY log_date";
    const [results]=await promisePool.execute(sql, [userId]);
    return res.status(200).json({ success: true, data: results });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getNotificationsPage = async (req, res) => {
  try {
    const { fromPopup } = req.query;
    let fromPopupQuery = "";
    if (fromPopup) {
      fromPopupQuery = " WHERE u.fcmToken IS NOT NULL"
    }
    const sql = `SELECT u.id, u.username, u.email, u.referralCode, u.usedCount, u.totalCount, u.isTrial, u.isTester, u.isSideKickUser, u.relistingCount, u.fcmToken, u.createdAt FROM users u${fromPopupQuery}`;
    const [results]=await promisePool.execute(sql);
    return res.status(200).json({ success: true, data: results });
  } catch (error) {
    console.log(error);
    return res.status(400).json({ success: false, message: error.message });
  }
}

exports.getSubscriptionsData = async (req, res) => {
  try {
    const sql = `SELECT s.*, u.email, u.username, u.referralCode from subscriptions s LEFT JOIN users u ON s.userId=u.id WHERE status='active';
    SELECT s.*, u.email, u.username, u.referralCode FROM subscriptions s LEFT JOIN users u ON s.userId=u.id WHERE s.createdAt > CURDATE() AND status='active';`;
    const [results] = await promisePool.query(sql);
    return res.status(200).json({ success: true, data: { subscriptions: results[0], subscriptionsToday: results[1] } });
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}


exports.getOverViewGraphsData = async (req, res) => {
  try {
    const allSubscriber = `SELECT DateSequence.date AS date,
                    IFNULL(COUNT(subscriptions.id), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN subscriptions ON DATE(subscriptions.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const allUnSubscriber = `SELECT DateSequence.date AS date,
                    IFNULL(SUM(CASE WHEN subscriptions.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN subscriptions ON DATE(subscriptions.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const allRelistSubscriber = `SELECT DateSequence.date AS date,
                    IFNULL(SUM(CASE WHEN subscriptions.subscriptionType IS NOT NULL AND subscriptions.subscriptionType = 'relisting' THEN 1 ELSE 0 END), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN subscriptions ON DATE(subscriptions.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const allRelistUnSubscriber = `SELECT DateSequence.date AS date,
                    IFNULL(SUM(CASE WHEN subscriptions.subscriptionType IS NOT NULL AND subscriptions.subscriptionType = 'relisting' AND subscriptions.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN subscriptions ON DATE(subscriptions.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const allCrosslistingSubscriber = `SELECT DateSequence.date AS date,
                    IFNULL(SUM(CASE WHEN subscriptions.subscriptionType IS NOT NULL AND subscriptions.subscriptionType = 'crosslisting' THEN 1 ELSE 0 END), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN subscriptions ON DATE(subscriptions.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const allCrosslistingUnSubscriber = `SELECT DateSequence.date AS date,
                    IFNULL(SUM(CASE WHEN subscriptions.subscriptionType IS NOT NULL AND subscriptions.subscriptionType = 'crosslisting' AND subscriptions.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN subscriptions ON DATE(subscriptions.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const allMgSubscriber = `SELECT DateSequence.date AS date,
                    IFNULL(SUM(CASE WHEN subscriptions.subscriptionType IS NOT NULL AND subscriptions.subscriptionType = 'magiscriptor' THEN 1 ELSE 0 END), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN subscriptions ON DATE(subscriptions.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const allMgUnSubscriber = `SELECT DateSequence.date AS date,
                    IFNULL(SUM(CASE WHEN subscriptions.subscriptionType IS NOT NULL AND subscriptions.subscriptionType = 'magiscriptor' AND subscriptions.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN subscriptions ON DATE(subscriptions.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const allUsers = `SELECT DateSequence.date AS date,
                    IFNULL(COUNT(users.id), 0) AS data_count
                    FROM (
                    SELECT CURDATE() - INTERVAL n DAY AS date
                    FROM (
                        SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                        UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6
                        UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
                        UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12
                        UNION ALL SELECT 13
                    ) numbers
                    ) DateSequence
                    LEFT JOIN users ON DATE(users.createdAt) = DateSequence.date
                    GROUP BY DateSequence.date
                    ORDER BY DateSequence.date DESC;`;

    const trialUser30Days = `SELECT DATE_SUB(CURDATE(), INTERVAL n DAY) AS date,
                    COALESCE(COUNT(CASE WHEN isTrial = 1 THEN 1 ELSE NULL END), 0) AS data_count
                    FROM (
                        SELECT 0 AS n
                        UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4
                        UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8
                        UNION SELECT 9 UNION SELECT 10 UNION SELECT 11 UNION SELECT 12
                        UNION SELECT 13 UNION SELECT 14 UNION SELECT 15 UNION SELECT 16
                        UNION SELECT 17 UNION SELECT 18 UNION SELECT 19 UNION SELECT 20
                        UNION SELECT 21 UNION SELECT 22 UNION SELECT 23 UNION SELECT 24
                        UNION SELECT 25 UNION SELECT 26 UNION SELECT 27 UNION SELECT 28
                        UNION SELECT 29
                    ) AS days
                    LEFT JOIN users
                    ON DATE(createdAt) = DATE_SUB(CURDATE(), INTERVAL n DAY)
                    GROUP BY date
                    ORDER BY date DESC;`;

    const SubscribeUsers30Days = `SELECT DATE_SUB(CURDATE(), INTERVAL n DAY) AS date,
                    COUNT(s.id) AS data_count
                    FROM (
                        SELECT 0 AS n
                        UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4
                        UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8
                        UNION SELECT 9 UNION SELECT 10 UNION SELECT 11 UNION SELECT 12
                        UNION SELECT 13 UNION SELECT 14 UNION SELECT 15 UNION SELECT 16
                        UNION SELECT 17 UNION SELECT 18 UNION SELECT 19 UNION SELECT 20
                        UNION SELECT 21 UNION SELECT 22 UNION SELECT 23 UNION SELECT 24
                        UNION SELECT 25 UNION SELECT 26 UNION SELECT 27 UNION SELECT 28
                        UNION SELECT 29
                    ) AS days
                    LEFT JOIN subscriptions s
                    ON DATE(s.createdAt) = DATE_SUB(CURDATE(), INTERVAL n DAY)
                    GROUP BY date
                    ORDER BY date DESC;`;

    const results = await Promise.all([
      promisePool.query(allSubscriber),
      promisePool.query(allRelistSubscriber),
      promisePool.query(allCrosslistingSubscriber),
      promisePool.query(allUnSubscriber),
      promisePool.query(allRelistUnSubscriber),
      promisePool.query(allCrosslistingUnSubscriber),
      promisePool.query(trialUser30Days),
      promisePool.query(SubscribeUsers30Days),
      promisePool.query(allMgSubscriber),
      promisePool.query(allMgUnSubscriber),
      promisePool.query(allUsers)
    ]);

    const [allSubscriberData] = results[0];
    const [allRelistSubscriberData] = results[1];
    const [allCrosslistingSubscriberData] = results[2];
    const [allUnSubscriberData] = results[3];
    const [allUnRelistSubscriberData] = results[4];
    const [allUnCrosslistingSubscriberData] = results[5];
    const [trialUser30DaysData] = results[6];
    const [SubscribeUsers30DaysData] = results[7];
    const [allMgSubscriberData] = results[8];
    const [allUnMgSubscriberData] = results[9];
    const [allUsersData] = results[10];

    return res.json({
      success: true,
      data: {
        allSubscriberData: allSubscriberData,
        allRelistSubscriberData: allRelistSubscriberData,
        allCrosslistingSubscriberData: allCrosslistingSubscriberData,
        allUsersData: allUsersData,
        allUnSubscriberData: allUnSubscriberData,
        allUnRelistSubscriberData: allUnRelistSubscriberData,
        allUnCrosslistingSubscriberData: allUnCrosslistingSubscriberData,
        trialUser30DaysData: trialUser30DaysData,
        SubscribeUsers30DaysData: SubscribeUsers30DaysData,
        allMgSubscriberData: allMgSubscriberData,
        allUnMgSubscriberData: allUnMgSubscriberData
      }
    });
  } catch (e) {
    console.log(e);
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getRevenueData = async (req, res) => {
  try {
    const sql = `SELECT s.subscriptionType , sum(s.amountPaid)/100 as revenue FROM users u 
      INNER JOIN subscriptions s on u.id = s.userId 
      WHERE u.isTrial = 0 AND s.status ='active' 
      GROUP BY s.subscriptionType 
      ORDER BY s.subscriptionType;`;
    const [results] = await promisePool.query(sql);
    return res.json({ success: true, data: results });
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getFailedPublishedLogs = async (req, res) => {
  try {
    const { search, dateFrom, dateTo, server } = req.query;

    let filter = "";
    const queryParams = [server];

    if (search) {
      filter += ` AND (b.email LIKE ? OR b.fullName LIKE ? OR a.title LIKE ? OR a.failedMarkets LIKE ? OR a.inventoryId LIKE ?) `;
      queryParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
      queryParams.push(`%${search}%`);
    }

    if (dateFrom) {
      filter += `AND FROM_UNIXTIME(a.createdAt, '%Y-%m-%d') >= CAST(? as DATE) `;
      queryParams.push(dateFrom);
    }

    if (dateTo) {
      filter += `AND FROM_UNIXTIME(a.createdAt, '%Y-%m-%d') <= CAST(? as DATE) `;
      queryParams.push(dateTo);
    }

    const logsQuery = `SELECT a.userId, a.inventoryId, a.title, a.imgKey, a.publishType, a.targetMarkets, a.failedMarkets, FROM_UNIXTIME(a.createdAt, '%Y-%m-%d %h:%i %p') as createdAt, b.email, b.fullName, ? as server  
    FROM publish_logs a INNER JOIN users b ON a.userId = b.id
    WHERE a.failedMarkets != '[]'${filter}
    ORDER BY a.createdAt DESC;`;

    const [results] = await promisePool.query(logsQuery, queryParams);
    return res.json({ success: true, data: results });
  }catch(e) {
    console.log(e)
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateCreditInfo = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'updatedCredit', 'creditAmount', 'creditDays']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { userId, updatedCredit, creditAmount, creditDays, expiryDateCount } = req.body; 
    const creditUpdateSql = `UPDATE users SET totalCount = ? WHERE id = ?`;
    await promisePool.execute(creditUpdateSql, [updatedCredit, userId]);

    const insertToUserLogs = "INSERT INTO credit_logs (user_id_logs, credit_amount, credit_days, update_status) VALUES (?, ?, ?, ?)";
    await promisePool.execute(insertToUserLogs, [userId, creditAmount, creditDays, 'manual']);

    const searchUser = "SELECT id FROM credit_Infro WHERE user_id_credit = ?";
    const [searchUserResult] = await promisePool.query(searchUser, [userId]);

    if (searchUserResult.length === 0) {
      const insertCreditInfo = "INSERT INTO credit_Infro (user_id_credit, credit_amount, credit_time, expiry_time, run_time, expiry_date) VALUES (?, ?, ?, ?, ?, ?)";
      await promisePool.execute(insertCreditInfo, [userId, creditAmount, creditDays, expiryDateCount, 1, parseInt(expiryDateCount) * parseInt(creditDays)]);
    } else {
      const updateCreditInfo = "UPDATE credit_Infro SET credit_amount = ?, credit_time = ?, expiry_time = ?, expiry_date = DATE_ADD(NOW(), INTERVAL ? DAY) WHERE user_id_credit = ?";
      await promisePool.execute(updateCreditInfo, [creditAmount, creditDays, expiryDateCount, parseInt(expiryDateCount) * parseInt(creditDays), userId]);
    }

    return res.json({ success: true, message: "Credit updated successfully" });
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateCustomCredits = async (req, res) => {
  try {
    const { userId, customCredits } = req.body;
    const sql = `UPDATE users SET customCredits = ? WHERE id = ?`;
    const [results] = await promisePool.query(sql, [customCredits, userId]);
    return res.json({ success: true, data: results });
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateUserTotalCount = async (req, res) => {
  try {
    const { userId, totalCount } = req.body;
    const sql = `UPDATE users SET totalCount = ? WHERE id = ?`;
    const [results] = await promisePool.query(sql, [totalCount, userId]);
    return res.json({ success: true, data: results });
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateEmail = async (req, res) => {
  try {
    const { userId, email } = req.body;
    const sql = `UPDATE users SET email = ? WHERE id = ?`;
    const [results] = await promisePool.query(sql, [email, userId]);
    return res.json({ success: true, data: results });
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getAllUsersSubcriptionCreditsWithAccounts = async (req, res) => {
  try {
    const sql = ` SELECT u.id, u.username, u.email, u.referralCode, u.usedCount, u.totalCount,
                       u.isTrial, u.isTester, u.isSideKickUser, u.relistingCount, u.fcmToken,
                       u.createdAt, dc.username AS depop_user, mc.email AS mercari_email,
                       ea.ebayUsername AS ebay_username, pc.username AS poshmark_username,
                       kc.username AS kidizen_username
                FROM users u
                LEFT JOIN depop_accounts dc ON u.id = dc.userId
                LEFT JOIN mercari_accounts mc ON u.id = mc.userId
                LEFT JOIN ebay_accounts ea ON u.id = ea.userId
                LEFT JOIN poshmark_accounts pc ON u.id = pc.userId
                LEFT JOIN kidizen_accounts kc ON u.id = kc.userId`;
    const [results] = await promisePool.query(sql);
    return res.json({ success: true, data: results });
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getAllUserSubcriptionCredits = async (req, res) => {
  try {
    const sql = "SELECT * FROM subscriptions; SELECT * FROM subscriptions WHERE createdAt > CURDATE();";

    const [results] = await promisePool.query(sql);
    return res.json({ success: true, data: { subscriptions: results[0], subscriptionsToday: results[1] } });
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getInventoryData = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { userId } = req.query;
    const sql = `SELECT 
       inv.id,inv.title,inv.status,inv.importFrom,inv.createdAt,
       k_inv.area as kidizen_area,
       p_inv.area as poshmark_area,
       d_inv.area as depop_area,
       d_inv.area as depopSlug_area,
       e_inv.area as ebay_area,
       g_inv.area as grailed_area,
       m_inv.area as mercari_area,
       w_inv.area as whatnot_area,
       k_inv.listedId as kidizen,
       p_inv.listedId as poshmark,
       d_inv.listedId as depop,
       d_inv.depopSlug as depopSlug,
       e_inv.listedId as ebay,
       g_inv.listedId as grailed,
       m_inv.listedId as mercari,
       w_inv.listedId as whatnot
       from inventory inv
       left join kidizen_inventory k_inv on inv.id =  k_inv.inventoryId
       left join poshmark_inventory p_inv on inv.id = p_inv.inventoryId
       left join depop_inventory d_inv on inv.id = d_inv.inventoryId
       left join ebay_inventory e_inv on inv.id = e_inv.inventoryId
       left join grailed_inventory g_inv on inv.id = g_inv.inventoryId
       left join mercari_inventory m_inv on inv.id = m_inv.inventoryId
       left join whatnot_inventory w_inv on inv.id = w_inv.inventoryId
       WHERE inv.userId = ? order by inv.createdAt desc`;
    const [results] = await promisePool.query(sql, [userId]);
    return res.json({ success: true, data: { inventory: results} });
  }catch(e) {

    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateListedId = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, [ 'userId', 'listedMarket', 'listedId', 'listedItemId', 'listedArea']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { userId, listedMarket, listedId, listedItemId, listedArea, listedSlug } = req.body;
    const lowerMarketName = listedMarket?.toLowerCase();

    let sql;
    let queryParams;

    if (lowerMarketName === 'depop') {
      sql = `UPDATE ${lowerMarketName}_inventory SET listedId=?, depopSlug=?, updatedAt=NOW(), updatedBy="AP" WHERE userId=? AND inventoryId=? AND area=?`;
      queryParams = [listedId, listedSlug, userId, listedItemId, listedArea];
    } else {
      sql = `UPDATE ${lowerMarketName}_inventory SET listedId=?, updatedAt=NOW(), updatedBy="AP" WHERE userId=? AND inventoryId=? AND area=?`;
      queryParams = [listedId, userId, listedItemId, listedArea];
    }

    const [results] = await promisePool.query(sql, queryParams);
    return res.json({ success: true, data: results });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getPaidConversionRate = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['email']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  try {
    const { email } = req.query;
    const sql = 'SELECT paidConversionRate FROM users WHERE email = ?'
    const [results] = await promisePool.query(sql, [email]);
    console.log(results);
    return res.json({ success: true, data: results[0].paidConversionRate });
  } catch (error) {
    return res.status(400).json({ success: false, message:error.message });
  }
}

exports.getUserIdByEmail = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['email']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  try {
    const { email } = req.query;
    const sql = 'SELECT id FROM users WHERE email=?'
    const [results] = await promisePool.query(sql, [email]);
    return res.json({ success: true, data: results[0].id });
  } catch (error) {
    return res.status(400).json({ success: false, message:error.message });
  }
}

exports.getSalesStats = async (req, res) => {
  try {
    const topSellingBrand = `
      SELECT 
        brand,
        COUNT(*) AS sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (
          SELECT COUNT(*) 
          FROM inventory 
          WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 90 DAY
        ) AS total_sales_last_90_days
      FROM inventory
      WHERE status = 'sold' 
        AND (brand IS NOT NULL AND brand != '') 
        AND soldDate >= CURDATE() - INTERVAL 90 DAY
      GROUP BY brand
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const topSellingItem = `
      SELECT 
        title,
        COUNT(*) as sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (SELECT COUNT(*) 
        FROM inventory 
        WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 90 DAY) as total_sales_last_90_days
      FROM inventory
      WHERE status = 'sold' 
        AND (title IS NOT NULL AND title != '') 
        AND soldDate >= CURDATE() - INTERVAL 90 DAY
      GROUP BY title
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const topSeller = `
      SELECT 
        inv.userId, u.username, COUNT(inv.id) as sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (SELECT COUNT(*) 
          FROM inventory 
          WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 90 DAY) as total_sales_last_90_days
      FROM inventory inv
      INNER JOIN users u ON inv.userId = u.id
      WHERE inv.status = 'sold' AND inv.soldDate >= CURDATE() - INTERVAL 90 DAY
      GROUP BY inv.userId
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const topSellingBrandMonthly = `
      SELECT 
        brand,
        COUNT(*) as sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (SELECT COUNT(*) 
        FROM inventory 
        WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 30 DAY) as total_sales_last_30_days
      FROM inventory
      WHERE status = 'sold' 
        AND (brand IS NOT NULL AND brand != '') 
        AND soldDate >= CURDATE() - INTERVAL 30 DAY
      GROUP BY brand
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const topSellingItemMonthly = `
      SELECT 
        title,
        COUNT(*) as sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (SELECT COUNT(*) 
        FROM inventory 
        WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 30 DAY) as total_sales_last_30_days
      FROM inventory
      WHERE status = 'sold' 
        AND (title IS NOT NULL AND title != '') 
        AND soldDate >= CURDATE() - INTERVAL 30 DAY
      GROUP BY title
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const topSellerMonthly = `
      SELECT 
        inv.userId, u.username, COUNT(inv.id) as sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (SELECT COUNT(*) 
          FROM inventory 
          WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 30 DAY) as total_sales_last_30_days
      FROM inventory inv
      INNER JOIN users u ON inv.userId = u.id
      WHERE inv.status = 'sold' AND inv.soldDate >= CURDATE() - INTERVAL 30 DAY
      GROUP BY inv.userId
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const topSellingBrandYearly = `
      SELECT 
        brand,
        COUNT(*) as sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (SELECT COUNT(*) 
        FROM inventory 
        WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 365 DAY) as total_sales_last_365_days
      FROM inventory
      WHERE status = 'sold' 
        AND (brand IS NOT NULL AND brand != '') 
        AND soldDate >= CURDATE() - INTERVAL 365 DAY
      GROUP BY brand
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const topSellingItemYearly = `
      SELECT 
        title,
        COUNT(*) as sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (SELECT COUNT(*) 
        FROM inventory 
        WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 365 DAY) as total_sales_last_365_days
      FROM inventory
      WHERE status = 'sold' 
        AND (title IS NOT NULL AND title != '') 
        AND soldDate >= CURDATE() - INTERVAL 365 DAY
      GROUP BY title
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const topSellerYearly = `
      SELECT 
        inv.userId, u.username, COUNT(inv.id) as sold_count,
        ROUND(AVG(listingPrice), 1) AS avg_listing_price,
        (SELECT COUNT(*) 
          FROM inventory 
          WHERE status = 'sold' AND soldDate >= CURDATE() - INTERVAL 365 DAY) as total_sales_last_365_days
      FROM inventory inv
      INNER JOIN users u ON inv.userId = u.id
      WHERE inv.status = 'sold' AND inv.soldDate >= CURDATE() - INTERVAL 365 DAY
      GROUP BY inv.userId
      ORDER BY sold_count DESC
      LIMIT 10;
    `;

    const [topSellingBrandData] = await promisePool.query(topSellingBrand);
    const [topSellingItemData] = await promisePool.query(topSellingItem);
    const [topSellerData] = await promisePool.query(topSeller);

    const [topSellingBrandMonthlyData] = await promisePool.query(topSellingBrandMonthly);
    const [topSellingItemMonthlyData] = await promisePool.query(topSellingItemMonthly);
    const [topSellerMonthlyData] = await promisePool.query(topSellerMonthly);

    const [topSellingBrandYearlyData] = await promisePool.query(topSellingBrandYearly);
    const [topSellingItemYearlyData] = await promisePool.query(topSellingItemYearly);
    const [topSellerYearlyData] = await promisePool.query(topSellerYearly);

    return res.json({
      success: true,
      data: {
        topSellingBrandData: topSellingBrandData,
        topSellingItemData: topSellingItemData,
        topSellerData: topSellerData,
        topSellingBrandMonthlyData: topSellingBrandMonthlyData,
        topSellingItemMonthlyData: topSellingItemMonthlyData,
        topSellerMonthlyData: topSellerMonthlyData,
        topSellingBrandYearlyData: topSellingBrandYearlyData,
        topSellingItemYearlyData: topSellingItemYearlyData,
        topSellerYearlyData: topSellerYearlyData,
      }
    });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getSalesStatsGraph = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['topSellingItemDataTitle', 'topSellerDataUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { topSellingItemDataTitle, topSellerDataUserId } = req.query;

    const lastSevenDaysSalesStatsOfTopSellerItem = `
      WITH DateRange AS (
        SELECT CURDATE() - INTERVAL (n-1) DAY AS date
        FROM (
          SELECT ROW_NUMBER() OVER() AS n
          FROM information_schema.columns
        ) numbers
        WHERE n <= 7
      )
      
      SELECT d.date AS sale_date, COALESCE(sold_count_per_day, 0) AS sold_count_per_day
      FROM DateRange d
      LEFT JOIN (
        SELECT DATE(soldDate) as sale_date, COUNT(*) as sold_count_per_day
        FROM inventory
        WHERE status = 'sold' AND Date(soldDate) >= CURDATE() - INTERVAL 7 DAY
          AND title = ?
        GROUP BY sale_date
      ) sales_data ON d.date = sales_data.sale_date
      ORDER BY sale_date;
    `;

    const lastThirtyDaysSalesStatsOfTopSellerItem = `
      WITH DateRange AS (
        SELECT CURDATE() - INTERVAL (n-1) DAY AS date
        FROM (
          SELECT ROW_NUMBER() OVER() AS n
          FROM information_schema.columns
        ) numbers
        WHERE n <= 30 
      )
      
      SELECT d.date AS sale_date, COALESCE(sold_count_per_day, 0) AS sold_count_per_day
      FROM DateRange d
      LEFT JOIN (
        SELECT DATE(soldDate) as sale_date, COUNT(*) as sold_count_per_day
        FROM inventory
        WHERE status = 'sold' AND Date(soldDate) >= CURDATE() - INTERVAL 30 DAY
          AND title = ?
        GROUP BY sale_date
      ) sales_data ON d.date = sales_data.sale_date
      ORDER BY sale_date;
    `;

    const topSellerPersonItem = `
      SELECT id, title, brand, importFrom, soldPlatform
      FROM inventory
      WHERE userId = ? AND status = 'sold' AND soldDate >= CURDATE() - INTERVAL 90 DAY
      ORDER BY soldDate DESC;
    `;

    const lastSevenDaysSalesStatsOfTopSellerPersonItem = `
      WITH DateRange AS (
        SELECT CURDATE() - INTERVAL (n-1) DAY AS date
        FROM (
          SELECT ROW_NUMBER() OVER() AS n
          FROM information_schema.columns
        ) numbers
        WHERE n <= 7
      )
      
      SELECT d.date AS sale_date,
            COALESCE(COUNT(i.id), 0) AS daily_sold_count
      FROM DateRange d
      LEFT JOIN inventory i ON DATE(i.soldDate) = d.date
                          AND i.userId = ?
                          AND i.status = 'sold'
      GROUP BY sale_date
      ORDER BY sale_date;
    `;

    const lastThirtyDaysSalesStatsOfTopSellerPersonItem = `
      WITH DateRange AS (
        SELECT CURDATE() - INTERVAL (n-1) DAY AS date
        FROM (
          SELECT ROW_NUMBER() OVER() AS n
          FROM information_schema.columns
        ) numbers
        WHERE n <= 30
      )
      
      SELECT d.date AS sale_date,
            COALESCE(COUNT(i.id), 0) AS daily_sold_count
      FROM DateRange d
      LEFT JOIN inventory i ON DATE(i.soldDate) = d.date
                          AND i.userId = ?
                          AND i.status = 'sold'
      GROUP BY sale_date
      ORDER BY sale_date;
    `;

    const [topSellerPersonItemData] = await promisePool.query(topSellerPersonItem, [topSellerDataUserId]);
    const [lastSevenDaysSalesStatsOfTopSellerItemData] = await promisePool.query(lastSevenDaysSalesStatsOfTopSellerItem, [topSellingItemDataTitle]);
    const [lastThirtyDaysSalesStatsOfTopSellerItemData] = await promisePool.query(lastThirtyDaysSalesStatsOfTopSellerItem, [topSellingItemDataTitle]);
    const [lastSevenDaysSalesStatsOfTopSellerPersonItemData] = await promisePool.query(lastSevenDaysSalesStatsOfTopSellerPersonItem, [topSellerDataUserId]);
    const [lastThirtyDaysSalesStatsOfTopSellerPersonItemData] = await promisePool.query(lastThirtyDaysSalesStatsOfTopSellerPersonItem, [topSellerDataUserId]);

    return res.json({
      success: true,
      data: {
        topSellerPersonItemData: topSellerPersonItemData,
        lastSevenDaysSalesStatsOfTopSellerItemData: lastSevenDaysSalesStatsOfTopSellerItemData,
        lastThirtyDaysSalesStatsOfTopSellerItemData: lastThirtyDaysSalesStatsOfTopSellerItemData,
        lastSevenDaysSalesStatsOfTopSellerPersonItemData: lastSevenDaysSalesStatsOfTopSellerPersonItemData,
        lastThirtyDaysSalesStatsOfTopSellerPersonItemData: lastThirtyDaysSalesStatsOfTopSellerPersonItemData,
      }
    });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getInventoryOverviewData = async (req, res) => {
  try {
    const select_today_inv = `SELECT COUNT(inv.id) as total_today_inv FROM inventory inv WHERE inv.createdAt > CURDATE();`;
    const select_today_subs_inv = `SELECT COUNT(inv.id) as today_subs_inv FROM inventory inv INNER JOIN subscriptions sub ON sub.userId = inv.userId WHERE inv.createdAt > CURDATE(); `;
    const select_inv=`SELECT COUNT(id) as total_inv FROM inventory`;
    const select_subs_inv=`SELECT COUNT(inv.id) as total_subs_inv FROM inventory inv INNER JOIN subscriptions sub ON sub.userId = inv.userId ; `;
    const [inv_data]=await promisePool.query(select_inv);
    const [subs_inv_data]=await promisePool.query(select_subs_inv);
    const [today_inv]=await promisePool.query(select_today_inv);
    const [today_subs_inv]=await promisePool.query(select_today_subs_inv);

    return res.json({success: true, data: { inv_data:inv_data[0], subs_inv_data:subs_inv_data[0], today_inv:today_inv[0], today_subs_inv:today_subs_inv[0] }});
  }catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

//-------------------------------- ADMIN PANEL API END -------------------------------//