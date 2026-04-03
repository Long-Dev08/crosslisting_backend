"use strict"
const { pool, promisePool } = require('../db_connection');
const stripeClient = require('stripe');
const utils = require('../utils');
const _ = require('lodash');
const { SUBSCRIBE_STATUS, SUBSCRIBE_TYPES } = require('../consts');
const { Strings } = require("../strings");
const moment = require('moment');
const Cryptr = require('cryptr');
const stripeCryptr = new Cryptr(process.env.STRIPE_CRYPTR_KEY);

exports.createSubscription = (stripe, customerId, subscriptionType, itemCount, couponCode) => {
    // return new Promise(async (res, rej) => {
    //     try {
    //         // Create the subscription. Note we're expanding the Subscription's
    //         // latest invoice and that invoice's payment_intent
    //         // so we can pass it to the front end to confirm the payment
    //         let priceId;
    //         if (subscriptionType === SUBSCRIBE_TYPES.crosslisting) {
    //             priceId = process.env[`STRIPE_CL_PRICE_ID_${itemCount}`] ?? process.env.STRIPE_CL_PRICE_ID_50;
    //         } else if (subscriptionType === SUBSCRIBE_TYPES.relisting) {
    //             priceId = process.env[`STRIPE_RELISTING_PRICE_ID_${itemCount}`] ?? process.env.STRIPE_RELISTING_PRICE_ID_10;
    //         } else if (subscriptionType === SUBSCRIBE_TYPES.magiscriptor) {
    //             priceId = process.env[`STRIPE_MG_PRICE_ID_${itemCount}`] ?? process.env.STRIPE_MG_PRICE_ID_100;
    //         }
    //         if (!priceId) {
    //             return rej(new Error(Strings.invalidPriceId));
    //         }
            
    //         const subscription = await stripe.subscriptions.create({
    //             customer: customerId,
    //             items: [{
    //                 price: priceId
    //             }],
    //             coupon: couponCode,
    //             payment_behavior: 'default_incomplete',
    //             expand: ['latest_invoice.payment_intent']
    //         });
    //         res(subscription);
    //     } catch(e) {
    //         rej(e);
    //     }
    // });
}

exports.cancelSubscription = (stripe, subscriptionId) => {
    return new Promise(async (res, rej) => {
        try {
            const deleted = await stripe.subscriptions.del(subscriptionId, { prorate: true });
            res(deleted);
        } catch(e) {
            rej(e);
        }
    })
}

exports.retrieveSubscription = (stripe, subscriptionId) => {
    return new Promise(async (res, rej) => {
        try {
            const subscription = await stripe.subscriptions.retrieve(subscriptionId);
            res(subscription);
        } catch(e) {
            rej(e);
        }
    })
}

exports.retrieveSubscriptionList = async (stripe, customerId) => {
    try {
        if (!customerId) {
            return {
                data: []
            }
        }
        return await stripe.subscriptions.list({
            customer: customerId
        })
    } catch(e) {
        return {
            data: []
        }
    }
}

exports.retrieveSubscriptionListWithStatus = async (stripe, customerId, status = 'active') => {
    try {
        if (!customerId) {
            throw new Error("Customer Id not found");
        }
        return await stripe.subscriptions.list({
            customer: customerId,
            status
        })
    } catch(e) {
        throw e;
    }
}

exports.retrieveInvoice = async (stripe, invoiceId) => {
    try {
        return await stripe.invoices.retrieve(invoiceId)
    } catch (e) {
        throw e;
    }
}

exports.retrieveUpcomingInvoice = async (stripe, subscriptionId, customerId) => {
    try {
        return await stripe.invoices.retrieveUpcoming({
            customer: customerId,
            subscription: subscriptionId
        })
    } catch (e) {
        throw e;
    }
}

exports.retrievePaymentIntents = async (stripe, paymentIntent) => {
    try {
        return await stripe.paymentIntents.retrieve(paymentIntent)
    } catch (e) {
        throw e;
    }
}

exports.updateSubscription = (stripe, subscriptionId, params) => {
    return new Promise(async (res, rej) => {
        try {
            const updatedSubscription = await stripe.subscriptions.update(subscriptionId, params);
            res(updatedSubscription);
        } catch(e) {
            rej(e);
        }
    });
}

exports.getStripeCustomer = async (stripe, customerId) => {
    try {
        return await stripe.customers.retrieve(customerId);
    } catch (e) {
        throw e;
    }
}

exports.getPaymentMethods = async (stripe, customerId) => {
    try {
        return await stripe.paymentMethods.list({
            customer: customerId,
            type: "card",
        });
    } catch (e){
        throw e;
    }
}

exports.getCouponDetails = (stripe, coupon) => {
    return new Promise(async (res, rej) => {
        try {
            const details = await stripe.coupons.retrieve(coupon);
            res(details);
        } catch(e) {
            rej(e);
        }
    })
}

exports.getCouponDetailsFromPromoCode = (stripe, code, limit=1) => {
    return new Promise(async (res, rej) => {
        try {
            const promotionCodes = await stripe.promotionCodes.list({
                code, limit
            });
            if(promotionCodes.data.length > 0 && promotionCodes.data[0].coupon?.valid){
                res(promotionCodes.data[0].coupon);
            } else {
                rej({message: "Could not find coupon"})
            }
        } catch(e) {
            rej(e);
        }
    })
}

exports.createPercentCoupon = async (stripe, name, percent, currency = 'USD', duration = 'once') => {
    const coupon = await stripe.coupons.create({
        name,
        id: name,
        percent_off: percent,
        currency,
        duration
    });
    return coupon;
}

exports.stripeWebhook = async (req, res) => {
    const { data, type, clCustomerId, pskCustomerId } = req.body;
    if (!type) {
        return res.status(400).send(Strings.invalidWebhookType);
    }
    try {
        const dataObj = data.object;
        const pskStripe = stripeClient(stripeCryptr.decrypt(process.env.PSK_STRIPE_SECRET_KEY));
        const clStripe = stripeClient(process.env.CL_STRIPE_SECRET_KEY);
        let sql = 'SELECT id, isTester FROM users WHERE sCusId=?'
        const [users] = await promisePool.query(sql, [clCustomerId]);
        const userId = users[0]?.id;
        const isTester = users[0]?.isTester;
        if (!userId) {
            return res.send();
        }
        // Retrieve subscriptions list
        const [pskSubscriptions, clSubscriptions] = await Promise.all([
            this.retrieveSubscriptionList(pskStripe, pskCustomerId),
            this.retrieveSubscriptionList(clStripe, clCustomerId)
        ])

        let totalXCredits = 0, totalRelistingCount = 0;
        let subscriptions = _.flatten([pskSubscriptions.data, clSubscriptions.data])
        // subscriptions = subscriptions.filter(s => s.status === 'active')

        totalXCredits = subscriptions.reduce((preVal, curVal) => {
            const priceId = curVal.items.data[0].price.id;
            const productId = utils.getSubscriptionProductId(priceId);
            return preVal + utils.getTotalCLCredits(productId);
        }, 0);
        totalRelistingCount = subscriptions.reduce((preVal, curVal) => {
            const priceId = curVal.items.data[0].price.id;
            const productId = utils.getSubscriptionProductId(priceId);
            let totalCount = preVal + utils.getCLRelistingCount(productId);
            if (totalCount > 20) {
                totalCount = 20;
            }
            return totalCount;
        }, 0);
        if (isTester) {
            totalXCredits += 100;
            totalRelistingCount = 20;
        }

        if (type === 'invoice.payment_succeeded') {
            const subscriptionId = dataObj['subscription'];
            const amountPaid = dataObj['amount_paid'];
            const startedAt = new Date(dataObj.effective_at * 1000);
            const endAt = moment(startedAt).add(1, 'month').toDate();
            let productId;
            if (dataObj['billing_reason'] === 'subscription_create') {
                const lineData = dataObj.lines.data.find(d => d.type === 'subscription');
                const priceId = lineData.price.id;
                productId = utils.getSubscriptionProductId(priceId);
                sql = 'UPDATE users SET isTrial=0, usedCount=0, relistingCount=?, totalCount=? WHERE sCusId=?;'
            } else if (dataObj['billing_reason'] === 'subscription_update') {
                const lineData = _.find(dataObj.lines.data, data => !data.proration_details.credited_items);
                const priceId = lineData.price.id;
                productId = utils.getSubscriptionProductId(priceId);
                sql = 'UPDATE users SET isTrial=0, relistingCount=?, totalCount=? WHERE sCusId=?;'
            } else if (dataObj['billing_reason'] === 'subscription_cycle') {
                const lineData = _.find(dataObj.lines.data, data => data.type === 'subscription');
                const priceId = lineData.price.id;
                productId = utils.getSubscriptionProductId(priceId);
                sql = 'UPDATE users SET isTrial=0, usedCount=0, relistingCount=?, totalCount=? WHERE sCusId=?;'
            }
            sql += 'INSERT INTO subscriptions (userId, subscriptionId, customerId, amountPaid, subscriptionType, startedAt, endAt) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status=?, amountPaid=?, subscriptionType=?, startedAt=?, endAt=?'
            await promisePool.query(sql, [totalRelistingCount, totalXCredits, clCustomerId, userId, subscriptionId, clCustomerId, amountPaid, productId, startedAt, endAt, 
                                          SUBSCRIBE_STATUS.active, amountPaid, productId, startedAt, endAt]);
        } else if (type === 'customer.subscription.updated') {
            const subscriptionId = dataObj.items.data[0].subscription;
            const priceId = dataObj.items.data[0].price.id;
            const amountPaid = dataObj.items.data[0].plan.amount;
            const status = dataObj.status;
            const startedAt = new Date(dataObj.current_period_start * 1000);
            const endAt = new Date(dataObj.current_period_end * 1000);
            if (status === 'active') {
                const productId = utils.getSubscriptionProductId(priceId);
                sql = 'UPDATE users SET isTrial=0, totalCount=?, relistingCount=? WHERE sCusId=?; ' + 
                      'INSERT INTO subscriptions (userId, subscriptionId, customerId, amountPaid, subscriptionType, startedAt, endAt) VALUES (?, ?, ?, ?, ?, ?, ?) ' + 
                      'ON DUPLICATE KEY UPDATE status=?, amountPaid=?, subscriptionType=?, startedAt=?, endAt=?'
                await promisePool.query(sql, [totalXCredits, totalRelistingCount, clCustomerId, 
                                              userId, subscriptionId, clCustomerId, amountPaid, productId, startedAt, endAt, 
                                              SUBSCRIBE_STATUS.active, amountPaid, productId, startedAt, endAt]);
            }
        } else if (type === 'customer.subscription.deleted') {
            const subscriptionId = dataObj['id'];
            sql = 'UPDATE users SET totalCount=?, relistingCount=? WHERE sCusId=?; UPDATE subscriptions SET status=?, cancelledAt=NOW() WHERE subscriptionId=?';
            await promisePool.query(sql, [totalXCredits, totalRelistingCount, clCustomerId, SUBSCRIBE_STATUS.cancelled, subscriptionId]);
        }
        return res.send();
    } catch(e) {
        console.log("Stripe webhook exception: ", e);
        return res.status(400).send(e.message);
    }
}