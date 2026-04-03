"use strict"
const utils = require('../utils');
const axios = require('axios');
const { pool } = require('../db_connection');
const Cryptr = require('cryptr');
const  _ = require('lodash');
const fs = require('fs-extra');
const { LISTING_STATUS, MARKETS } = require('../consts');
const https = require('https');
const { Strings } = require('../strings');
const restAPIs = require('../rest_apis');
const poshmarkAPIs = require('../poshmark_apis');
const mercariAPIs = require('../mercari_apis');
const depopAPIs = require('../depop_apis');
const kidizenAPIs = require('../kidizen_apis');
const grailedAPIs = require('../grailed_apis');
const ebayAPIs = require('../ebay_apis');
const imageType = require('image-type');
const sharp = require('sharp');
const { compile } = require('html-to-text');
const HtmlParser = require('node-html-parser');
const ffmpeg = require('fluent-ffmpeg');

axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });
axios.defaults.maxContentLength = 1000000 * 10;

exports.loginVendoo = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'email', 'password']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    try {
        let { userId, email, password } = req.body;
        const url = 'https://www.googleapis.com/identitytoolkit/v3/relyingparty/verifyPassword?key=AIzaSyCISZqt-c8fkS7fSb7NeNMd66f4WnTQ5iw';
        const params = {
            email,
            password,
            returnSecureToken: true
        };
    
        const resp = await axios.post(url, params);
        const { displayName, localId, idToken } = resp.data;
    
        const userRoleApiKey = await this.getUserRoleApiKey(idToken);
    
        const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
        const encryptedPwd = cryptr.encrypt(password);
        let username = displayName || email;
    
        let sql = 'INSERT INTO vendoo_accounts (userId, username, voUserId, email, password, token, userRoleApiKey) VALUES (?, ?, ?, ?, ?, ?, ?) \
            ON DUPLICATE KEY UPDATE userId=?, username=?, email=?, password=?, token=?, userRoleApiKey=?; ' ;
    
        pool.query(sql, [userId, username, localId, email, encryptedPwd, idToken, userRoleApiKey,
            userId, username, email, encryptedPwd, idToken, userRoleApiKey], (err) => {
                if (err) throw err;
            })
    
        const data = {
            email,
            username,
            voUserId: localId
        }
        return res.status(200).json({ success: true, data })
    } catch (e) {
        return res.status(200).json({ success: false, message: 'Invalid username or password!' })
    }    
}

exports.getUserRoleApiKey = async (token) => {
    const url = 'https://web.vendoo.co/api/rest/v1/user/service-keys'

    const headers = {
        'Authorization': 'Bearer ' + token,
    }

    const resp = await axios.get(url, { headers });
    return resp.data?.data?.elasticsearch.userRoleApiKey;
}

exports.getVendooConnectedMarketplaces = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['userId', 'voUserId']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    const { userId, voUserId } = req.query;
    const userRoleApiKey = await this.getUserRoleApiKeyFromDB(userId, voUserId);
    //get only one item
    let offset = 0; 
    let limit = 30;
    const vendooItems = await this.getVendooItems(userRoleApiKey, offset, limit);
    const listedOn = vendooItems?.aggregations?.listed_on?.buckets;
    let connectedMarkets = listedOn?.map(market => ({market: market.key, items: market.doc_count, username: undefined}));

    let listingData = {};
    //get all listed item details per marketplace
    for (const data of vendooItems.hits.hits) {
        const { listings } = data._source;
        await Promise.all(Object.entries(listings).map(([marketName, listingData]) => new Promise(async (res) => {
            if (listingData?.listing_url && MARKETS[marketName]) {
                const index = connectedMarkets.findIndex(c => c.market?.toLowerCase() === marketName.toLowerCase())
                if (index !== -1 && !connectedMarkets[index]?.username) {
                    const username = await this.getVendooStoreUsername(listingData.listing_url, marketName);
                    connectedMarkets[index].username = username;
                }
            }
            res()
        })))
        if (connectedMarkets.findIndex(cM => cM.username == undefined) === -1) {
            break;
        }
    }
    /* await Promise.all(vendooItems.hits.hits.map(async data => {
        const { listings } = data._source;
        await Promise.all(Object.entries(listings).map(async ([key, value]) => {
            if (value?.listing_id && MARKETS[key]) {
                if (!listingData[key]) {
                    listingData[key] = []
                }
                const index = connectedMarkets.findIndex(c => c.market?.toLowerCase() === key.toLowerCase())
                if (index !== -1 && !connectedMarkets[index]?.username && value?.listing_url) {
                    const username = await this.getVendooStoreUsername(value.listing_url, key);
                    connectedMarkets[index].username = username;
                }
                //get only 5 links per markets
                if ( listingData[key].length <= 5){
                    listingData[key].push({ listingId: listings?.[key]?.listing_id, listingUrl: listings?.[key]?.listing_url })
                }
                
            }
        }));
    })) */

    return res.status(200).json({ success: true, connectedMarkets, listingData })
}

exports.getVendooStoreUsername = async (url, market) => {
    try {
        let username;
        if (market.toLowerCase() === MARKETS.poshmark.toLowerCase()) {
            const resp = await axios.get(url);
            const rootDOM = HtmlParser.parse(resp.data);
            username = _.last(rootDOM.querySelector('[data-et-name="username"]')?.getAttribute("href")?.split("/"))
        } else if (market.toLowerCase() === MARKETS.mercari.toLowerCase()) {
            const urlParts = url.split("/")
            const listingId = urlParts[urlParts.length - (url.endsWith("/") ? 2 : 1 )]
            const proxy = utils.getProxyRackProxy('US');
            const accessToken = await mercariAPIs.getBasicAccessToken();
            const headers = {
                'accept': '*/*',
                'accept-encoding': 'gzip, deflate, br',
                'accept-language': 'en-US,en;q=0.9',
                'content-type': 'application/json',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:92.0) Gecko/20100101 Firefox/92.0',
                'authorization': 'Bearer ' + accessToken,
            }
            const params = {
                operationName: 'productQuery',
                variables: JSON.stringify({
                    "id": listingId,
                    "limit": 60,
                    "includeSimilarItems": false,
                    "includePublicComments": false
                }),
                extensions: JSON.stringify({
                    "persistedQuery": {
                    "version": 1,
                    "sha256Hash": "3a5c403ab465a36dc88717fd95396708ee9deaf2646395b34cd24484a35f3a8d"
                    }
                })
            }
            
            const resp = await axios.get('https://www.mercari.com/v1/api', { params, headers, proxy, maxRedirects: 0 });
            username = resp.data.data?.item?.seller?.sellerName
        } else if (market.toLowerCase() === MARKETS.depop.toLowerCase()) {
            const urlParts = url.replace(/\/+$/, '').split('/');
            const slug = urlParts[urlParts.length - 1];
            username = slug.split('-')[0];
        } else if (market.toLowerCase() === MARKETS.ebay.toLowerCase()) {
            const resp = await axios.get(url);
            const rootDOM = HtmlParser.parse(resp.data);
            let storeUrl = rootDOM.querySelector(".x-sellercard-atf__info__about-seller>a").getAttribute("href");
            const urlParams = new URLSearchParams(storeUrl);
            username  = urlParams.get('https://www.ebay.com/sch/i.html?_ssn');
        // } else if (market.toLowerCase() === MARKETS_NOT_SUPPORT.kidizen.toLowerCase()) {
        //     const resp = await axios.get(url);
        //     const rootDOM = HtmlParser.parse(resp.data);
        //     const href = rootDOM.querySelector("a.Profile--ellipsis").getAttribute("href");
        //     username = _.last(_.split(href, "/"));
        } else if (market.toLowerCase() === MARKETS.grailed.toLowerCase()) {
            const proxy = utils.getProxyRackProxy('US');
            const resp = await axios.get(url, { proxy })
            const rootDOM = HtmlParser.parse(resp.data);
            const propsJson = JSON.parse(rootDOM.querySelector("#__NEXT_DATA__")?.innerText);
            username = propsJson?.props?.pageProps?.listing?.seller?.username;
        }
        return username.trim();
    } catch (e) {
        return null;
    }
}

exports.getVendooStoreNameFromUrl = async (req, res) => {
    const { url, market } = req.query;    
    const username = await this.getVendooStoreUsername(url, market);
    return res.status(200).json({ success: true, username})
}

exports.getUserRoleApiKeyFromDB = async (userId, voUserId) => {
    return new Promise((resolve, reject) => {
        try {
            let sql = 'SELECT userRoleApiKey FROM vendoo_accounts WHERE userId=? AND voUserId=?;';
            pool.query(sql, [userId, voUserId], async (err, results) => {
                if (err) throw err;
                const [{ userRoleApiKey }] = results;
                resolve(userRoleApiKey);
            })
        } catch (e) {
            reject(e);
        }
    })
}

exports.getVendooItems = async (userRoleApiKey, offset, limit) => {

        let loop = true, count = 0;
        let hits, aggregations;
        while(loop) {
            count++;

            const listedOn = await Promise.all(Object.entries(MARKETS).map(async ([key, value]) => {
                return MARKETS[key]?.toLowerCase();
             }));
             try {
                const body = {
                    "sort": [
                        {
                            "item.date_created": {
                                "order": "desc"
                            }
                        }
                    ],
                    "aggs": {
                        "status": {
                            "terms": {
                                "field": "item.status",
                                "size": 10
                            }
                        },
                        "labels": {
                            "terms": {
                                "field": "item.labels",
                                "size": 500
                            }
                        },
                        "listed_on": {
                            "terms": {
                                "field": "item.listed_on",
                                "size": 20
                            }
                        }
                    },
                    "size": Number(limit),
                    "from": Number(offset),
                    "query": {
                        "bool": {
                            "should": [],
                            "must": [
                                {
                                    "terms": {
                                        "item.status": [
                                            "active"
                                        ]
                                    }
                                },
                                {
                                    "bool": {
                                        "must": [
                                            {
                                                "term": {
                                                    "item.listed_on": "poshmark"
                                                }
                                            }
                                        ],
                                        "must_not": [],
                                        "should": []
                                    }
                                },
                                {
                                    "match": {
                                        "doc_status": "active"
                                    }
                                },
                                {
                                    "terms": {
                                        "item.listed_on": listedOn
                                    }
                                }
                            ]
                        }
                    },
                    "highlight": {
                        "fields": {
                            "item.sku": {},
                            "item.title": {}
                        }
                    }
                };
            
                const options = {
                    method: 'POST',
                    url: 'https://web.vendoo.co/api/elasticsearch/prod_inventory_alias/_search',
                    headers: { Authorization: `ApiKey ${userRoleApiKey}` },
                    data: body
                };
            
                const response = await axios.request(options);
                const data = response.data;

                if (data || count > 3) {
                    loop = false;
                    hits = data?.hits;
                    aggregations = data?.aggregations;
                }
            } catch(e) {
                console.log(e?.data?.message || e?.message || 'vendoo error');
            }
        }
        return { hits, aggregations};
    
}

exports.getMarketItemDetails = async (req, res) => {
    try {
        const { listedId, userId, market } = req.query;    
        let itemData;
        switch (MARKETS[market]) {
            case MARKETS.poshmark:
                result = await poshmarkAPIs.getPoshmarkItemDetails(userId, listedId);
                itemData = await this.processItemFromPoshmark(result);
                break;
            case MARKETS.mercari:
                result = await this.getMercariItemDetails(userId, listedId);
                itemData = await this.processItemFromMercari(result);
                break;
            case MARKETS.depop:
                result = await depopAPIs.getDepopItemDetails(userId, listedId);
                itemData = await this.processItemFromDepop(result);
                break;
            case MARKETS.ebay:
                result = await ebayAPIs.getEbayItemDetails(userId, listedId);;
                itemData = await this.processItemFromEbay(result);
                break;
            // case MARKETS_NOT_SUPPORT.kidizen:
            //     result = await this.getKidizenItemDetails(userId, listedId);
            //     itemData = await this.processItemFromKidizen(result, listedId);
            //     break;
            case MARKETS.grailed:
                result = await grailedAPIs.getGrailedItemDetails(userId, listedId);
                itemData = await this.processItemFromGrailed(result);
                break;
            default:
                return;
        };

        return res.status(200).json({ success: true, itemData});
    } catch(error) {
        return res.status(200).json({ success: false, message: error?.message});
    }
}

exports.reImportVendooItem = async (req, res) => {
    try {
        const { listedId, userId } = req.query;  
        const marketsToImport = ["poshmark", "kidizen", "depop", "grailed", "mercari", "ebay"];
        const item = await this.getVendooItem(userId, listedId); 
        const listings = JSON.parse(item.listings);
        const _item = JSON.parse(item.itemData);
        const itemData = { item_id: item.listedId, listings, item: _item }; 
        const accounts = await restAPIs.getAllAccounts(userId);

        const importResult = await this.processVendooItems(userId, itemData, accounts, marketsToImport, true);
        return res.status(200).json({ success: true, data: importResult});
    } catch(error) {
        return res.status(200).json({ success: false, message: error?.message});
    }
}

exports.processVendooItems = async (userId, itemData, accounts, marketsToImport, reDownloadImage = false) => {
    const { item_id, listings, item } = itemData;    
    const listedMarkets = [];
    const inventoryIds = []; //incase of multiple inventory Id get only 1
    const alreadyImportMarket = [];
    let inventoryId;

    //check if item exists in vendoo_inventory to avoid duplicate when reimporting items from Vendoo
    const vendooItemExists = await this.checkItemExistInVendooIventory(userId, item_id);
    if (vendooItemExists){
        inventoryId = vendooItemExists[0]?.inventoryId;
    }

    await Promise.all(Object.entries(listings).map(async ([key, value]) => {
        if (value?.listing_id && MARKETS[key] && marketsToImport.includes(MARKETS[key].toLowerCase())) {
            const area = await utils.getMarketAreaFromUrl(listings?.[key]?.listing_url);
            listedMarkets.push(`${MARKETS[key]}_${area}`);

            //check if item exists in CL inventory
            const itemExists = await this.checkItemExist(userId, MARKETS[key], listings?.[key]?.listing_id);
            if (itemExists && itemExists.length > 0) {
                inventoryIds.push(itemExists[0]?.inventoryId)
                alreadyImportMarket.push({ market: MARKETS[key],inventoryId:  itemExists[0]?.inventoryId});
            }
        }
    }));
    
    //add vendoo in listedMarkets
    listedMarkets.push('Vendoo');
    const errorReasons = [];
    const successMarkets = [];

    //tag other marketplaces and save inventory
    await Promise.all(Object.entries(listings).map(async ([key]) => { 
        if (typeof MARKETS[key] !== 'undefined' && marketsToImport.includes(MARKETS[key].toLowerCase())) {
             //dont import already imported items unless reimport
            const isAlreadyImported = alreadyImportMarket.filter(m => m.market.toLowerCase() === MARKETS[key].toLowerCase())[0];  
            if (!isAlreadyImported || reDownloadImage) {
                const marketArea = await utils.getMarketAreaFromUrl(listings?.[key]?.listing_url);
                const listedId = listings?.[key]?.listing_id;
                let itemData = {}, result = {}, depopSlug = null;
                try {
                    //no account for the current market then add error in database
                    if (typeof accounts?.[key]?.[marketArea] === 'undefined') {
                        errorReasons.push({ [key]: `Cannot find the linked account.` });
                        this.saveVendooImportLogs(userId, item_id, MARKETS[key], listedId, 0, `Cannot find the linked account.`);
                    } 
                    //with account for the current market then proceed to importing data 
                    else {
                        switch (MARKETS[key]) {
                            case MARKETS.poshmark:
                                result = await poshmarkAPIs.getPoshmarkItemDetails(accounts.poshmark?.[marketArea]?.pmUserId, listedId);
                                itemData = await this.processItemFromPoshmark(result);
                                break;
                            case MARKETS.mercari:
                                result = await this.getMercariItemDetails(accounts.mercari?.[marketArea]?.mcrUserId, listedId);
                                itemData = await this.processItemFromMercari(result);
                                break;
                            case MARKETS.depop:
                                result = await depopAPIs.getDepopItemDetails(accounts.depop?.[marketArea]?.userInfo?.dpUserId, listedId);
                                itemData = await this.processItemFromDepop(result);
                                break;
                            case MARKETS.ebay:
                                result = await ebayAPIs.getEbayItemDetails(accounts.ebay?.[marketArea]?.ebayUserId, listedId);;
                                itemData = await this.processItemFromEbay(result);
                                break;
                            // case MARKETS_NOT_SUPPORT.kidizen:
                            //     result = await this.getKidizenItemDetails(accounts.kidizen?.[marketArea]?.kzUserId, listedId);
                            //     itemData = await this.processItemFromKidizen(result, listedId);
                            //     break;
                            case MARKETS.grailed:
                                result = await grailedAPIs.getGrailedItemDetails(accounts.grailed?.[marketArea]?.gdUserId, listedId);
                                itemData = await this.processItemFromGrailed(result);
                                break;
                            //not yet supported by vendoo
                            // case MARKETS_NOT_SUPPORT.vinted:
                            //     result = await this.getVintedItemDetails(accounts.vinted?.[marketArea]?.vdUserId, listedId)
                            //     itemData = await this.processItemFromVinted(result);
                            //     break;
                            // case MARKETS.etsy:
                            //     result = await this.getEtsyItemDetails(accounts.vinted?.[marketArea]?.vdUserId, listedId)
                            //     itemData = await this.processItemFromEtsy(result);
                            //     break;
                            default:
                                return;
                        };

                        const marketData = itemData.market_data;
                        //if already exist in CL inventory then tag as active
                        if (inventoryId) {
                            const tagData = { 
                                userId, 
                                inventoryId, 
                                market: MARKETS[key], 
                                area: marketArea,
                                data: marketData, 
                                listedId, 
                                listedMarkets 
                            };
                            
                            await this.tagActiveListing(tagData); 
                            const assets = itemData?.inventory_data?.assets;
                            if (reDownloadImage && assets.length > 0) {
                                await this.downloadPhotos(inventoryId, assets);
                            }
                        } 
                        //save in CL inventory 
                        else {
                            const listedFrom = `${MARKETS[key]}_${marketArea}`;
                            const inventoryData = { mode: "active", userId, ...itemData.inventory_data, listedMarkets, listedFrom };
                            //update inventoryId
                            inventoryId = await this.saveImportedListing(inventoryData)                  
                            await restAPIs.saveMarketInventory(userId, inventoryId, marketData, listedId, marketArea, MARKETS[key], depopSlug);
                            const assets = inventoryData.assets;
                            await this.downloadPhotos(inventoryId, assets);
                        }

                        successMarkets.push(MARKETS[key]);
                        this.saveVendooImportLogs(userId, item_id, MARKETS[key], listedId, 1, 'Import success.');
                    }
                } catch(error) {
                    let reason;
                    // if (MARKETS[key] === MARKETS_NOT_SUPPORT.kidizen && error.statusText === 'Proxy Authentication Required') {
                    //     reason = 'Proxy Authentication Required.';
                    // } else 
                    if (MARKETS[key] === MARKETS.poshmark && (typeof(error) === 'undefined' || error === null || error === "null")) {
                        reason = 'Item not found or item is archived.';
                    } else if (typeof error === 'string' ) {
                        reason = error;
                    } else {
                        reason = error[key.toLowerCase()] ?? error?.message;
                    }
                    errorReasons.push({[MARKETS[key]]: reason});
                    this.saveVendooImportLogs(userId, item_id, MARKETS[key], listedId, 0, reason ? reason : 'Item not found or item is archived.');
                }          
            }
        }      
    }));

    //save data to vendoo inventory
    if (inventoryId) {
        this.saveVendooItems(
            userId,
            inventoryId,
            JSON.stringify({item_id, listings, item}),
            item_id,
            JSON.stringify(errorReasons)
        )
    }

    //save import status
    this.saveVendooImportStatus(userId, item_id, JSON.stringify(errorReasons), JSON.stringify(successMarkets), inventoryId ? 'imported' : 'not imported', JSON.stringify(listings), JSON.stringify(item));
    
    return { item_id, inventoryId, errorReasons, successMarkets};
}

exports.getMercariItemDetails = async (mcrUserId, itemId) => {
    return new Promise((resolve, reject) => {
        const sql = 'SELECT userId, name AS mcrUsername, cookie, accessToken, csrfToken, deviceInfo FROM mercari_accounts WHERE mcrUserId=?'
        pool.query(sql, [mcrUserId], async (err, results) => {
            if (err) throw err;           
            try {
                if (results.length === 0) reject({mercari: Strings.mcrAccountNotFound});
                const { userId, mcrUsername, cookie, accessToken, csrfToken, deviceInfo } = results[0];
                const item = await mercariAPIs.getMercariItemDetails(userId, mcrUserId, mcrUsername, itemId, cookie, accessToken, csrfToken, deviceInfo);
                const title = item.name;
                const description = item.description;
                const condition = item.itemCondition;
                const brand = item.brand?.brandName ?? null;
                const tags = _.join(item.tags.tags, ',');
                const listingPrice = `${item.price / 100}`;
                const originPrice = `${item.originalPrice / 100}`;
                const assets = item.photos;
                const categories = item.itemCategoryHierarchy
                const size = item.itemSize;
                const currency = 'USD';
                const seller = item.seller.sellerName;
                resolve({
                    id: itemId,
                    assets,
                    itemDetails: { title, description, brand, condition, tags, categories, size },
                    prices: { listingPrice, originPrice, currency },
                    seller
                })                
            } catch(e) {
                reject({mercari: e.response?.data?.message ?? e.message})
            }
        });
    })
}

exports.getKidizenItemDetails = async (kzUserId, itemId) => {
    try{
        const data = await kidizenAPIs.getKidizenItemDetails(kzUserId, itemId);
        return data;
    } catch (e) {
        let message = e?.statusText || Strings.errRetry;               
        throw new Error(message);
    }
}

exports.processItemFromPoshmark = async (item) => {
    let assets = _.map([item.cover_shot, ...item.pictures], (pic) => ({
        uri_large: pic.url_large,
        uri: pic.url_small,
        type: pic.content_type,
    }));
    if (item.videos?.length > 0) {
        const video = item.videos[0];
        assets.splice(1, 0, {
          fileName: video.filename,
          key: video.id,
          uri: video.media.video_media_content["720p"],
          type: "video",
        });
    }

    const {title, description, brand, condition, shipping_discount_type} = item;
    const tags = _.join(item.style_tags, ",");
    const sku = item.seller_private_info?.sku;
    let primaryColor, secondaryColor;
    if (item.colors && item.colors.length > 0) {
        primaryColor = _.toLower(item.colors[0].name);
        if (item.colors.length > 1) {
            secondaryColor = _.toLower(item.colors[1].name);
        }
    }
    
    const listingPrice = item.price_amount.val;
    const originPrice = item.original_price_amount.val;
    const currency = item.price_amount.currency_code;
  
    // data for poshmark_inventory
    const itemDetails =  { title, description, brand, nwt:condition, addToBoutique: condition === "ret" ? "yes" : "no", tags, primaryColor, secondaryColor };
    const categories = {
        department: item.catalog?.department, 
        category: item.catalog?.category, 
        subCategory: item.catalog?.category_features[0],
        departmentLabel: item.catalog?.department_obj?.display, 
        categoryLabel: item.catalog?.category_obj?.display, 
        subCategoryLabel: item.catalog?.category_feature_objs?.[0]?.display
    };         
    const sizes = {
        sizeSystem: item.inventory?.size_quantities?.[0].size_system, 
        sizeSetTags: item.inventory?.size_quantities?.[0].size_set_tags, 
        sizeObj: item.inventory?.size_quantities?.[0].size_obj
    };
    const prices = { listingPrice, originPrice, discount: shipping_discount_type, currency } ;
    const additionalDetails = {sku, costPrice:null, otherInfo: null, inventoryStatus: item.inventory?.status };   //implement this if possible
  
    const market_data = {      
        itemDetails,
        categories,
        sizes,
        prices,
        additionalDetails
    };

    const inventory_data = {
        itemId: item.id,
        assets,
        primaryDetails: {
            title: market_data?.itemDetails?.title,
            description: market_data?.itemDetails?.description,
            brand: market_data?.itemDetails?.brand,
            condition: market_data?.itemDetails?.nwt === "not_nwt" ? 4 : 1, // 1: New With Tags / Box, 4: Pre-Owned
            primaryColor: market_data?.itemDetails?.primaryColor,
            secondaryColor: market_data?.itemDetails?.secondaryColor,
            listingPrice: market_data?.prices?.listingPrice,
            originPrice: market_data?.prices?.originPrice, 
            currency: market_data?.prices?.currency
        },
        secondaryDetails: {
            costPrice: market_data?.additionalDetails?.costPrice,
            sku: market_data?.additionalDetails?.sku,
            upc: null,
            rnNumber: null,
            tags: market_data?.itemDetails?.tags,
            internalNotes: null
        },
    };

    return { market_data, inventory_data };

};

exports.processItemFromMercari = async (itemInfo) => {
    const MERCARI_COLOR_ITEMS = [
        { value: 1, label: "Black", hexCode: "#000000" },
        { value: 2, label: "Grey", hexCode: "#959595" },
        { value: 3, label: "White", hexCode: "#FFFFFF" },
        { value: 4, label: "Beige", hexCode: "#F3EADE" },
        { value: 5, label: "Red", hexCode: "#EB4826" },
        { value: 6, label: "Pink", hexCode: "#EB88E3" },
        { value: 7, label: "Purple", hexCode: "#8F38F6" },
        { value: 8, label: "Blue", hexCode: "#0047BB" },
        { value: 9, label: "Green", hexCode: "#73DA5F" },
        { value: 10, label: "Yellow", hexCode: "#F9D949" },
        { value: 11, label: "Orange", hexCode: "#F3A93B" },
        { value: 12, label: "Brown", hexCode: "#654241" },
        { value: 13, label: "Gold", hexCode: "#F2E491" },
        { value: 14, label: "Silver", hexCode: "#C3C6CB" }
    ];

    const assets = _.map(itemInfo.assets, ass => ({ uri_large: ass.imageUrl, uri: ass.thumbnail, type: "image/jpeg" }));
    const { title, description, brand, condition, tags, size, colorId } = itemInfo.itemDetails;
    let mercariImportedColor = MERCARI_COLOR_ITEMS.find(itr =>itr.value===colorId)?.label?.toLowerCase();
    if(mercariImportedColor==="grey"){
        mercariImportedColor='gray'
    } else if(mercariImportedColor==="beige"){
        mercariImportedColor='tan'
    }
    const { listingPrice, originPrice, currency } = itemInfo.prices;
    
    const primaryCate = itemInfo.itemDetails?.categories?.find(c => c.level === 0);
    const sub1Cate = itemInfo.itemDetails?.categories.find(c => c.level === 1);
    const sub2Cate = itemInfo.itemDetails?.categories.find(c => c.level === 2);

    // data for mercari_inventory
    const itemDetails = {title, description, brand, tags, condition:condition?.id, color:colorId, colorLabel: mercariImportedColor};
    const categories = {
        category: primaryCate?.itemCategoryHierarchyId, 
        subCategory: sub1Cate?.itemCategoryHierarchyId, 
        sndSubCategory: sub2Cate?.itemCategoryHierarchyId,
        categoryLabel: primaryCate?.name, 
        subCategoryLabel: sub1Cate?.name, 
        sndSubCategoryLabel: sub2Cate?.name, 
        customFieldValues:null 
    };
    const itemSize = {
        sizeId: size?.id,
        sizeName: size?.sizeName
    }
    const shippingInfo = {}; //implement
    const prices = {listingPrice, originPrice, currency};
            
    let market_data = {
        itemDetails,
        categories,
        size:itemSize,
        shippingInfo,
        prices
    };        

    const inventory_data = {
        itemId: itemInfo.id,
        assets,
        primaryDetails: {
            title: market_data?.itemDetails?.title,
            description: market_data?.itemDetails?.description,
            brand: market_data?.itemDetails?.brand,
            condition: market_data?.itemDetails?.condition,
            primaryColor: market_data?.itemDetails?.colorLabel,
            secondaryColor: null,
            listingPrice: market_data?.prices?.listingPrice,
            originPrice: market_data?.prices?.originPrice,
            currency: market_data?.prices?.currency
        },
        secondaryDetails:{
            costPrice:null,
            sku: null,
            upc: null,
            rnNumber: null,
            tags: market_data?.itemDetails?.tags,
            internalNotes: null
        }
    };
      
    return { market_data, inventory_data };
}

exports.processItemFromDepop = async (itemInfo, dpUserId) => {
    const assets = _.map(itemInfo.pictures, pic => {
        const widthArr = pic.map(p => p.width);
        const maxWidth = Math.max(...widthArr);
        const minWidth = Math.min(...widthArr);
        const maxWidthPic = pic.find(p => p.width === maxWidth).url;
        const minWidthPic = pic.find(p => p.width === minWidth).url;
        return ({ uri_large: maxWidthPic, uri: minWidthPic, type: "image/jpeg" })
    });
    
    const { description, categoryId, brandName: brand, condition, sizes, colour, source, age, style, price } = itemInfo;
    const conditionId = condition?.id;
    let data = await depopAPIs.getDepopCategories({ dpUserId });
    const subCategoryLabel = data["" + categoryId]?.name;
    const parentCateId = data["" + categoryId]?.parentId;
    const prmCategoryLabel = parentCateId ? data["" + parentCateId]?.name : "";
    const departmentId = data["" + categoryId]?.parentId;
    const departmentLabel = departmentId ? data["" + departmentId]?.name : "";
    const listingPrice = price?.priceAmount;
    const shippingPrice = price?.nationalShippingCost;
    const currency = price?.currencyName;

    // depop_inventory data
    const categories = {
        departmentVal: departmentId,
        departmentLabel: departmentLabel,
        prmCateVal: parentCateId,
        prmCateLabel: prmCategoryLabel,
        subCateVal: categoryId,
        subCateLabel: subCategoryLabel,
        sizeVal: sizes?.id,
        sizeLabel: sizes?.name,
        quantityVal: sizes?.quantity
    };
    const brandCond = {
        brand,
        condition: conditionId
    };
    const enhances = {
        colour: colour?.map(item => item.id),
        source: source?.map(item => item.id),
        age: age?.map(item => item.id),
        style: style?.map(item => item.id),
    };
    const locationShipping = { priceAmount: listingPrice, shippingPrice, currency }; //complete this later
    const market_data = {
        itemId: itemInfo.id,
        description,
        categories,
        brandCond,
        enhances,
        locationShipping
    };
  
    const inventory_data = {
        itemId: itemInfo.id,
        assets,
        primaryDetails: {
            title: market_data?.categories?.subCateLabel,
            description: market_data?.description,
            brand: market_data?.brandCond?.brand,
            condition: this.getPrimaryConditionFromDepopCondition(market_data?.brandCond?.condition),
            primaryColor: market_data?.enhances?.colour?.[0],
            secondaryColor: market_data?.enhances?.colour?.[1],
            listingPrice: market_data?.locationShipping?.priceAmount,
            originPrice: 0,
            currency: market_data?.locationShipping?.currency
        },
        secondaryDetails:{
            costPrice:null,
            sku:null,
            upc: null,
            rnNumber: null,
            tags:"",
            internalNotes: null
        }
    };
        
    return { market_data, inventory_data };
}

exports.getPrimaryConditionFromDepopCondition = (dpConditionId) => {
    let conditionId = null;
    if (dpConditionId) {
      if (dpConditionId === "brand_new") {
          conditionId = 1;
      } else if (dpConditionId === "used_excellent") {
          conditionId = 2;
      } else if (dpConditionId === "used_like_new") {
          conditionId = 3;
      } else if (dpConditionId === "used_good") {
          conditionId = 4;
      } else if (dpConditionId === "used_fair") {
          conditionId = 5;
      }
    }
    return conditionId;
  }

const convert = compile({ 
wordwrap: false, 
selectors: [
    { selector: 'img', format: 'skip' },
    { selector: 'a', format: 'skip' }
]});

exports.processItemFromEbay = async (itemData) => {
    let itemInfo = { 
        description: _.trim(convert(itemData.Description)), 
        id: itemData.ItemID, 
        sellingStatus: itemData.SellingStatus, 
        shippingPackageDetails: itemData.ShippingPackageDetails,
        title: itemData.Title,
        postalCode: itemData.PostalCode,
        pictureURLs: _.map(_.flatten([itemData.PictureDetails.PictureURL]), p => p.includes("$_1.JPG") ? _.replace(p, '$_1.JPG', '$_32.JPG') : _.replace(p, '$_12.JPG', '$_32.JPG')),
        itemSpecifics: itemData.ItemSpecifics?.NameValueList ?? [],
        conditionId: itemData.ConditionID,
        conditionLabel: itemData.ConditionDisplayName,
        categoryId: itemData.PrimaryCategory.CategoryID,
        currency: itemData.Currency,
        sku: itemData.SKU,
        shippingDetails: itemData.ShippingDetails,
        categoryLabel: itemData.PrimaryCategory.CategoryName,
        upc: itemData.ProductListingDetails?.UPC, 
        sellerProfiles: itemData.SellerProfiles,
        listingType: itemData.ListingType,
        listingDuration: itemData.ListingDuration,
        startPrice: itemData.StartPrice,
        buyItNowPrice: itemData.BuyItNowPrice,
        reservedPrice: itemData.ReservePrice,
        bestOfferDetails: itemData.BestOfferDetails, 
        listingDetails: itemData.ListingDetails
    }
    const videoId = itemData.VideoDetails?.VideoID;
    if (videoId) {
        const playUrl = await ebayAPIs.getEbayVideoUrl(ebayUserId, accessToken, videoId);
        itemInfo['videoURL'] = playUrl;
    }

    let assets = _.map(itemInfo.pictureURLs, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
    if (itemInfo.videoURL) {
        const fileName = _.last(_.split(itemInfo.videoURL, '/'));
        assets.splice(1, 0, { uri: itemInfo.videoURL, type: 'video', fileName });
    }

    const { description, sellingStatus, shippingPackageDetails, title, postalCode, itemSpecifics, conditionId, categoryId, categoryLabel, currency } = itemInfo;
  
    let color, brand, size;
    if(itemSpecifics.constructor === Array){
        color = _.lowerFirst(itemSpecifics.find(i => i.Name === "Color")?.Value);
        if(color === "beige"){
            color = "tan";
        }
        brand = itemSpecifics.find(i => i.Name === "Brand")?.Value;
        size = itemSpecifics.find(i => i.Name === "Size")?.Value;
    }else{
        if(itemSpecifics?.Name === "Brand"){ 
            brand = itemSpecifics?.Value;
        }else if(itemSpecifics?.Name === "Size"){ 
            size = itemSpecifics?.Value;
        } else if(itemSpecifics?.Name === "Color"){
            color = _.lowerFirst(itemSpecifics?.Value);
            if(color === "beige"){
                color = "tan";
            }
        }
    }
    
    // ebay_inventory data
    const productDetails = {
        title, 
        description, 
        sku : itemInfo.sku, 
        upc: itemInfo.upc,
    };
    let productAspects = {};
    if(itemSpecifics.constructor === Array){
        itemSpecifics.forEach( item => {
            if(item.Value.constructor === Array) {   
                productAspects[item.Name] = item.Value; 
            } else {
                productAspects[item.Name] = [item.Value]; 
            }
        });
    } else {
        productAspects[itemSpecifics.Name] = itemSpecifics?.Value; 
    }
    const cateAndConds = {
        categoryId: parseInt(categoryId),
        categoryLabel: categoryLabel?.replaceAll(":", ">"),
        conditionValue: conditionId,
        brand,
        color,
        size
    };
    const packageWeightAndSize= {
        dimensions:{
            length: shippingPackageDetails.PackageLength, 
            width: shippingPackageDetails.PackageLength, 
            height: shippingPackageDetails.PackageDepth
        }, 
        weight:{ 
            lb: shippingPackageDetails.WeightMajor, 
            oz: shippingPackageDetails.WeightMinor,
        }
    };
    const shippingLocation = postalCode;
    const businessPolicies = {
        fulfillmentPolicyId: itemInfo.sellerProfiles?.SellerShippingProfile?.ShippingProfileID,
        paymentPolicyId: itemInfo.sellerProfiles?.SellerPaymentProfile?.PaymentProfileID,
        returnPolicyId: itemInfo.sellerProfiles?.SellerReturnProfile?.ReturnProfileID
    };
    const pricingFormat = (itemInfo.listingType === "FixedPriceItem") ? "FIXED_PRICE" : "AUCTION" ;
    const bestOfferTerms = {
        bestOfferEnabled: !!itemInfo.bestOfferDetails?.BestOfferEnabled? JSON.parse(itemInfo.bestOfferDetails?.BestOfferEnabled ) : false,
        autoAcceptPrice: { value: itemInfo.listingDetails?.BestOfferAutoAcceptPrice?? null},
        autoDeclinePrice: { value: itemInfo.listingDetails?.MinimumBestOfferPrice?? null},
    };
    const pricingInfo = {
        format: pricingFormat,
        listingDuration: itemInfo.listingDuration,
        pricingSummary: {
            price: { value: itemInfo.listingDetails?.BuyItNowAvailable === "true" ? itemInfo.listingDetails?.ConvertedBuyItNowPrice : itemInfo.listingDetails?.ConvertedStartPrice },
            auctionStartPrice: { value: itemInfo.startPrice},
            auctionReservePrice: { value: itemInfo.reservedPrice },
            currency
        }
    };

    const market_data = {
        productDetails,
        productAspects,
        cateAndConds,
        packageWeightAndSize,
        shippingLocation,
        businessPolicies,
        pricingFormat,
        pricingInfo,
        bestOfferTerms
    }

    const inventory_data = {
        itemId: itemInfo.id,
        assets,
        primaryDetails: {
            title: market_data?.productDetails?.title,
            description: market_data?.productDetails?.description,
            brand: market_data?.cateAndConds?.brand,
            condition: this.getPrimaryConditionFromEbayCondition(market_data?.cateAndConds?.conditionValue),
            primaryColor: market_data?.cateAndConds?.color,
            secondaryColor: null,
            listingPrice: market_data?.pricingInfo?.pricingSummary?.price?.value,
            originPrice:0,
            currency: market_data?.pricingInfo?.pricingSummary?.currency
        },
        secondaryDetails:{
            costPrice: null,
            sku: market_data?.productDetails?.sku, 
            upc: market_data?.productDetails?.upc,
            rnNumber: null,
            tags:"",
            internalNotes: null
        }
    };

    return { market_data, inventory_data };
}

exports.getPrimaryConditionFromEbayCondition = (ebConditionId) => {
    let conditionId = null;
    if (ebConditionId === "1000") {
        conditionId = 1;
    } else if (ebConditionId === "1500") {
        conditionId = 2;
    } else if (ebConditionId === "1750") {
        conditionId = 3;
    } else if (ebConditionId === "3000" || ebConditionId === "4000" || ebConditionId === "5000") {
        conditionId = 4;
    } else if (ebConditionId === "6000" || ebConditionId === "7000") {
        conditionId = 5;
    }
    return conditionId;
}

exports.processItemFromKidizen = async (itemInfo, itemId) => {
    let assets = _.map(itemInfo.photos, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
    const { title, description, category, categoryLabel, subCategory, subCategoryLabel, gender, genderLabel, size, sizeLabel, brand, brandProfileId, brandLabel, condition, conditionLabel, price, shippingAmount, bundleOnly, excludeFromDiscount, currency } = itemInfo;
  
    const market_data = { 
        assets, 
        itemDetails: { 
            title, 
            description, 
            condition,
            conditionLabel
        }, 
        categories: { 
            size,
            sizeLabel, 
            gender,
            genderLabel, 
            category,
            categoryLabel,
            subCategory,
            subCategoryLabel,
            brand,
            brandProfileId,
            brandLabel,
        }, 
        prices: { 
            listingPrice: price, 
            currency
        }, 
        additionalDetails: { 
            bundleOnly, 
            excludeFromDiscount 
        }
    }
    
    const inventory_data = {
        itemId,
        assets,
        primaryDetails: {
            title: market_data?.itemDetails?.title,
            description: market_data?.itemDetails.description,
            brand: market_data?.categories?.brandLabel,
            condition: this.getPrimaryConditionFromKidizenCondition(market_data?.itemDetails?.condition),
            primaryColor: null,
            secondaryColor: null,
            listingPrice: market_data?.prices?.listingPrice,
            originPrice: 0, 
            currency: market_data?.prices?.currency
        },
        secondaryDetails:{
            costPrice: null,
            sku: null,
            upc: null,
            rnNumber: null,
            tags: null,
            internalNotes: null
        }
    };
    
    return { market_data, inventory_data };
}

exports.getPrimaryConditionFromKidizenCondition = (kdConditionId) => {
    let conditionId = null;
    if (kdConditionId === 0) {
        conditionId = 1;
    } else if (kdConditionId === 1) {
        conditionId = 2;
    } else if (kdConditionId === 2 || kdConditionId === 3 || kdConditionId === 4) {
        conditionId = 4;
    } else if (kdConditionId === 5) {
        conditionId = 5;
    }
    return conditionId;
}

exports.processItemFromGrailed = async (itemInfo) => {
    let assets = _.map(itemInfo.photos, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
    const { title, description, size, exact_size, pretty_size, price, floorPrice, department, category, subCategoryLabel, subCategory, photos, brands, brandLabel, buyNow, makeOffer, currency, condition, colors, tags, measurements } = itemInfo;
    const market_data = { 
        assets, 
        itemDetails: { 
            title, 
            description, 
            condition, 
            tags: tags.join(","), 
            color: colors[0]
        }, 
        categories: { 
            department,
            category,
            subCategory,  
            subCategoryLabel,     
            size,
            exact_size,
            pretty_size,
            brands,
            brandLabel,
            measurementsOptions: measurements.map((measurement) => ({ label: "", value: measurement.inches?.toString(), id: measurement.measurement_type_id })), 
            selectedUnitIndex: 0
        }, 
        prices: { 
            listingPrice: price?.toString(), 
            floorPrice: floorPrice?.toString(),
            currency: currency 
        }, 
        additionalDetails: { 
            buyNow, 
            makeOffer 
        } 
    }

    const inventory_data = {
        itemId: itemInfo.id,
        assets,
        primaryDetails: {
            title: market_data?.itemDetails?.title,
            description: market_data?.itemDetails?.description,
            brand: market_data?.categories?.brandLabel,
            condition: this.getPrimaryConditionFromGrailedCondition(market_data?.itemDetails?.condition),
            primaryColor: market_data?.itemDetails?.color,
            secondaryColor: null,
            listingPrice: market_data?.prices?.listingPrice,
            originPrice: 0, 
            currency : market_data?.prices?.currency
        },
        secondaryDetails:{
            costPrice:null,
            sku: null,
            upc: null,
            rnNumber: null,
            tags: market_data?.itemDetails?.tags,
            internalNotes: null
        }
    };
        
    return { market_data, inventory_data };
}

exports.getPrimaryConditionFromGrailedCondition = (gdCondition) => {
    let conditionId = null;
    if (gdCondition === "is_new") {
        conditionId = 1;
    } else if (gdCondition === "is_gently_used") {
        conditionId = 4;
    } else if (gdCondition === "is_used") {
        conditionId = 4;
    } else if (gdCondition === "is_worn") {
        conditionId = 5;
    }
    return conditionId;
}

exports.processItemFromVinted = async (itemInfo) => {
    let assets = _.map(itemInfo.photos, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
    const { title, description, category, categoryLabel, size, sizeLabel, brand, brandLabel,isbn, length, width, colors, colorLabels, gameRating, packageSize, condition, conditionLabel, materials, price, currency, isUnisex, domesticShipping, internationalShipping } = itemInfo;
    const market_data = { 
      assets, 
      itemDetails: { 
        title, 
        description
      }, 
      categories: { 
        category, 
        categoryLabel, 
        size, 
        sizeLabel,
        brand, 
        brandLabel,
        isbn, 
        length, 
        width, 
        colors, 
        colorLabels, 
        gameRating, 
        packageSize, 
        condition, 
        conditionLabel, 
        materials, 
        isUnisex, 
        domesticShipping, 
        internationalShipping 
      }, 
      prices: { 
        listingPrice: price,
        currency
      } 
    }
    const inventory_data = {
        itemId: itemInfo.id,
        assets,
        primaryDetails: {
            title: market_data?.itemDetails?.title,
            description: market_data?.itemDetails?.description,
            brand: market_data?.categories?.brandLabel,
            condition: this.getPrimaryConditionFromVintedCondition(market_data?.categories?.condition),
            primaryColor: market_data?.categories?.colorLabels?.[0],
            secondaryColor: market_data?.categories?.colorLabels?.[1],
            listingPrice: market_data?.prices?.listingPrice,
            originPrice: 0, 
            currency: market_data?.prices?.currency
        },
        secondaryDetails:{
            costPrice:null,
            sku: null,
            upc: null,
            rnNumber: null,
            tags: null,
            internalNotes: null
        }
    };

    return { market_data, inventory_data };
}

exports.getPrimaryConditionFromVintedCondition = (vdConditionId) => {
    let conditionId = null;
    if( vdConditionId === 6){
      conditionId = 1
    } else { 
      conditionId = vdConditionId + 1;
    }
    return conditionId;
  }

exports.processItemFromEtsy = async (itemInfo) => {
    let assets = _.map(itemInfo.photos, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
    const {
        title, 
        description, 
        price, 
        category,
        tags, 
        materials,
        currency
    } = itemInfo;
  
    const market_data = { assets, itemDetails: { title, description, tags, materials }, categories: { category }, prices: { listingPrice: price, currency } }
    const inventory_data = {
        itemId: itemInfo.id,
        assets,
        primaryDetails: {
            title: market_data?.itemDetails?.title,
            description: market_data?.itemDetails?.description,
            listingPrice: market_data?.prices?.listingPrice,
            originPrice: 0, 
            currency: market_data?.prices?.currency
        },
        secondaryDetails:{
            costPrice:null,
            sku: null,
            upc: null,
            rnNumber: null,
            tags: null,
            internalNotes: null
        },
    };

    return { market_data, inventory_data };
}
  
exports.getInventoryItemById = async (inventoryId) => {
    return new Promise((resolve, reject) => {
        try {
            const sql = 'SELECT * FROM inventory WHERE id=?'
            pool.query(sql, [inventoryId], (err, results) => {
                if (err) throw err;
                if(results.length === 0) resolve([]);
                resolve(results[0])
            })
        } catch (e) {
            reject([]);
        }
    })
}


exports.checkItemExist = async (userId, market, listedId) => {
    return new Promise((resolve, reject) => {
        try {
            let sql = `SELECT inventoryId FROM ${market.toLowerCase()}_inventory WHERE userId=? AND listedId=?;`;
            pool.query(sql, [userId, listedId], async (err, results) => {
                if (err) throw err;
                resolve(results);
            })
        } catch (e) {
            reject([]);
        }
    })
}

exports.checkItemExistInVendooIventory = async (userId, listedId) => {
    return new Promise((resolve, reject) => {
        try {
            let sql = `SELECT inventoryId FROM vendoo_inventory WHERE userId=? AND listedId=?;`;
            pool.query(sql, [userId, listedId], async (err, results) => {
                if (err) throw err;
                resolve(results);
            })
        } catch (e) {
            reject([]);
        }
    })
}

exports.saveImportedListing = async (itemData) => {
    return new Promise((resolve, reject) => {
        const { userId, itemId, primaryDetails, secondaryDetails, importFrom, listedMarkets } = itemData;
        const { title, description, brand, condition, primaryColor, secondaryColor, listingPrice, originPrice, currency } = primaryDetails;
        const { costPrice, sku, upc, rnNumber, tags, internalNotes } = secondaryDetails;

        const status = LISTING_STATUS.active;
        const incompleteMarkets = [];

        try {
            let sql = 'INSERT INTO inventory (itemId, userId, title, description, brand, itemCondition, sku, tags, ' +
                'primaryColor, secondaryColor, listingPrice, originPrice, costPrice, currencyCode, internalNotes, status, importFrom, ' +
                'upc, rnNumber, incompleteMarkets, listedMarkets) VALUES ' +
                '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
            let queryParams = [itemId, userId, title, description, brand, condition, sku, tags,
                primaryColor, secondaryColor, listingPrice, originPrice, costPrice, currency ?? 'USD', internalNotes, status, importFrom,
                upc, rnNumber, JSON.stringify(incompleteMarkets), JSON.stringify(listedMarkets)];

            pool.query(sql, queryParams, async (err, result) => {
                if (err) throw err;
                resolve(result.insertId);
            });
        } catch (e) {
            reject(null);
        }
    })
}

exports.tagActiveListing = async (itemData) => {
    return new Promise(async (resolve, reject) => {
        const { userId, inventoryId, market, data, listedId, depopSlug, area, dpUserId, listedMarkets } = itemData;
        try {
           
            let { incompleteMarkets } = await new Promise((resolve) => {
                const sql = 'SELECT * FROM inventory WHERE id=?'
                pool.query(sql, [inventoryId], (err, results) => {
                    if (err) throw err;
                    resolve(results[0]);
                });
            });
    
            let queryParams = [];
            let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
            arrIncompleteMarkets.filter(market => !listedMarkets.includes(market));
            await restAPIs.saveMarketInventory(userId, inventoryId, data ?? "", listedId, area, market);
            let sql = 'UPDATE inventory SET listedMarkets=?, incompleteMarkets=? WHERE id=?;';
            queryParams = [...queryParams, JSON.stringify(listedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];
            pool.query(sql, queryParams, (err) => {
                if (err) throw err;
                resolve(true)
            });
        } catch (e) {
            reject({[market]: e.message});
        }        
    })
}

exports.downloadPhotos = async (inventoryId, assets) => {
    let downloadDir = 'public/assets/inventory/' + inventoryId;
    if (!(await fs.exists(downloadDir))) {
        await fs.mkdir(downloadDir);
    }
    const picDownPromises = _.map(assets, ass => {
        return new Promise(async (res, rej) => {
            let fileName;
            let fileUrl;
            if (ass.type.includes('video')) {
                fileName = ass.fileName;
                fileUrl = ass.uri;
            } else {
                fileName = utils.makeId(8) + '.jpg';
                fileUrl = ass.uri_large;
            }
            if (_.endsWith(fileUrl, '.m3u8')) {
                const destPath = downloadDir + '/' + fileName;
                res(await utils.uploadImageToS3(process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + inventoryId + '/' + fileName, destPath, false, false));
            } else {
                try {
                    await utils.downloadFile(fileUrl, downloadDir, fileName);
                    // Upload file to S3 storage
                    const destPath = downloadDir + '/' + fileName;
                    const imgType = imageType(await fs.readFile(destPath));
                    res(await utils.uploadImageToS3(process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + inventoryId + '/' + fileName, destPath, !!imgType, !!imgType))
                } catch (e) {
                    rej(e);
                }
            }
        })
    });
    try {
        const fileNames = await Promise.all(picDownPromises);
        const unzippedFileNames = _.unzip(fileNames);
        const sql = 'UPDATE inventory SET photos=?, thumbnails=? WHERE id=?';
        pool.query(sql, [_.join(_.compact(unzippedFileNames[0]), ','), _.join(_.compact(unzippedFileNames[1]), ','), inventoryId], (err) => {
            if (err) throw err;
            return true;
        });
    } catch (e) {
        return false;
    } finally {
        fs.rm(downloadDir, { recursive: true, force: true });
    }
}

exports.saveVendooItems = (userId, inventoryId, data, itemId, importErrors) => {
    try {
        let sql = `INSERT INTO vendoo_inventory (inventoryId, userId, data, listedId, importErrors) VALUES (?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE inventoryId=?, userId=?, data=?, listedId=?, importErrors=?;` ;
    
        pool.query(sql, [inventoryId, userId, data, itemId, importErrors, inventoryId, userId, data, itemId, importErrors], (err) => {
            if (err) throw err;
        })
    } catch (e) {
        console.log(e);
    }
}

exports.saveVendooImportStatus = (userId, listedId, errorMarkets, successMarkets, status, listings, itemData) => {
    try {
        let sql = `INSERT INTO vendoo_imports (userId, listedId, errorMarkets, successMarkets, status, listings, itemData) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE userId=?, listedId=?, errorMarkets=?, successMarkets=?, status=?, listings=?, itemData=?;` ;
    
        pool.query(sql, [userId, listedId, errorMarkets, successMarkets, status, listings, itemData, userId, listedId, errorMarkets, successMarkets, status, listings, itemData], (err) => {
            if (err) throw err;
        })
    } catch (e) {
        console.log(e);
    }
}

exports.saveVendooImportLogs = (userId, vendooItemId, listedMarket, listedId, isImported, remarks) => {
    try {
        let sql = `INSERT INTO vendoo_import_logs (userId, vendooItemId, listedMarket, listedId, isImported, remarks) VALUES (?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE userId=?, vendooItemId=?, listedMarket=?, listedId=?, isImported=?, remarks=?;` ;
    
        pool.query(sql, [userId, vendooItemId, listedMarket, listedId, isImported, remarks, userId, vendooItemId, listedMarket, listedId, isImported, remarks], (err) => {
            if (err) throw err;
        })
    } catch (e) {
        console.log(e);
    }
}

exports.getAllVendooItems = async (userId) => {
    return new Promise((resolve, reject) => {
        try {
            let sql = `SELECT * FROM vendoo_imports WHERE userId=?;`;
            pool.query(sql, [userId], async (err, results) => {
                if (err) throw err;
                resolve(results);
            })
        } catch (e) {
            reject([]);
        }
    })
}

exports.getVendooItem = async (userId, listedId) => {
    return new Promise((resolve, reject) => {
        try {
            let sql = `SELECT * FROM vendoo_imports WHERE userId=? AND listedId=?;`;
            pool.query(sql, [userId, listedId], async (err, results) => {
                if (err) throw err;
                resolve(results[0]);
            })
        } catch (e) {
            reject([]);
        }
    })
}


exports.getVendooImportLogs =  async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['userId']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    const { userId } = req.query;
    try {
        let sql = `SELECT COUNT(*) AS imported FROM vendoo_imports WHERE userId = ? AND status = 'imported';
                    SELECT COUNT(*) AS not_imported FROM vendoo_imports WHERE userId = ? AND status = 'not imported';
                    SELECT userId, listedMarket, count(*) as errorCount, (CASE WHEN remarks = 'null' OR IFNULL(remarks, '') = '' THEN 'Item not found or item is archived.' ELSE remarks END) as remarks 
                FROM vendoo_import_logs WHERE userId=? AND isImported=0 
                GROUP BY userId, listedMarket, remarks;`;
        pool.query(sql, Array(sql.split("userId").length - 1).fill(userId), (err, results) => {
            if (err) throw err;
            return res.json({ 
                success: true, 
                imported: results[0][0]['imported'], 
                not_imported: results[1][0]['not_imported'],
                error_items: results[2]
            });
        });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}