exports.Strings = {
  // common
  invalidEmail: "Invalid email address",
  invalidCountryCode: "Invalid country code",
  invalidPostalCode: "Invalid postal code",
  invalidCouponCode: "Invalid coupon code",
  invalidMarket: "Invalid market",
  invalidPackageName: "Invalid package name",
  invalidServiceKey: "Invalid service account key",
  titleRequired: "Title field is required.",
  descRequired: "Description field is required.",

  unknownError: "Sorry, but an error occurred.",
  userNotFound: "Cannot find the user.",
  accountNotFound: "Cannot find the linked account",
  tokenNull: "Token cannot be null",
  photoRequired: "You are required to upload at least one photo.",
  publishSuccess: "Publishing success!",
  invItemNotFound: "Cannot find closet account or inventory item",
  itemIdNotFound: "Item Id is empty",
  errRetry: "An error occurred. Please try again.",
  errNoShopInfo: "Cannot find Shop information. Please start your shop in Etsy.",
  errMediaNotFound: "Cannot locate media files", 
  errImageUpload: "An image uploading error occurred. Please try again.", 
  errUnkownMedia: "Unknown media file detected.",
  errCaptchaToken: "Cannot retrieve a Captcha or IOBB token",
  filesRequired: "Files are required fields",
  invalidDraftId: "Listing Draft ID cannot be null",
  upgradeRequired: "You are using an old version of the app. Please upgrade.",
  incorrectData: "Incorrect data",
  noAvailableProxyPort: "There's no more available proxy ports",
  fileNotFound: "The file does not exist",
  errOnImageSize: "Cannot assess the image size",
  errRequest: "Request errored. Please try again.",

  subscribeRequired: "Additional publishing is not available. Please subscribe to our plan to continue.",
  outOfCredits: "You are out of crosslisting credits.",
  invalidStripeCustomerId: "Stripe customer ID cannot be null.",
  alreadySubscribed: "You already subscribed to the plan.",
  subscriptionNotFound: "A subscription cannot be found",
  subscribeRecommend: "Please subscribe to one of our multi-platform plans that supports relisting on platforms other than Poshmark.",
  invalidPriceId: "Price ID cannot be null",
  invalidWebhookType: "The webhook type is not set properly",

  markAsSold: "Mark item as sold",
  delistFailedPM: "Whoops! Unable to delist a sold item from Poshmark. Kindly delist this item manually from Poshmark.",
  delistFailedMCR: "Whoops! Unable to delist a sold item from Mercari. Kindly delist this item manually from Mercari.",
  delistFailedDP: "Whoops! Unable to delist a sold item from Depop. Kindly delist this item manually from Depop.",
  delistFailedEB: "Whoops! Unable to delist a sold item from eBay. Kindly delist this item manually from eBay.",
  delistFailedKD: "Whoops! Unable to delist a sold item from Kidizen. Kindly delist this item manually from Kidizen.",
  delistFailedGD: "Whoops! Unable to delist a sold item from Grailed. Kindly delist this item manually from Grailed.",
  delistFailedVD: "Whoops! Unable to delist a sold item from Vinted. Kindly delist this item manually from Vinted.",
  delistFailedET: "Whoops! Unable to delist a sold item from Etsy. Kindly delist this item manually from Etsy.",
  delistFailedWN: "Whoops! Unable to delist a sold item from Whatnot. Kindly delist this item manually from Whatnot.",
  
  automaticRetry: "An error occurred. Automatically retrying. Please wait.",
  inventoryDataNotFound: "Cannot find the inventory data.",
  notForSale: "This item is not for sale.",
  skipRelistingForLikes: "The item wasn't relisted because it had garnered likes.",
  publishInProgress: "The publishing is currently in progress.",

  notAllowsCreateSubscription: "Creating subscription of old Crosslisting plan is not allowed. Please use the new payment link https://payment.poshsidekick.com",
  notAllowsUpdateSubscription: "Updating subscription of old Crosslisting plan is not allowed. Please use the new payment link https://payment.poshsidekick.com",
  
  // magiscription
  mgGenFailed: "Failed to retrieve magiscription.",
  mgSubscribeRequired: "Additional usage not available. Please subscribe to our magiscriptor plan and continue.",
  mgDailyLimit: "You can use magiscriptor up to 50 times a day.",
  
  // poshmark
  pmRelinkAccountRequired: "Re-link your Poshmark account",
  pmAccountNotFound: "Cannot find the linked Poshmark account.",
  pmUserIdNotFound: "Cannot find the linked Poshmark user ID.",
  pmUKClosed: "The Poshmark UK marketplace has closed.",
  pmAccountAlreadyLinked: "Poshmark account in the area is already linked",

  // mercari
  mcrRelinkAccountRequired: "Re-link your Mercari account",
  mcrAccountExpired: "Your Mercari account is expired in Sidekick Tools. Please re-link your Mercari account.",
  mcrAccountNotFound: "Cannot find the linked Mercari account.",
  mcrInvalidUserId: "Invalid user ID. Please log out first and try again.",
  mcrRetryConnect: "Sorry, but we couldn't connect your Mercari account for now. Please try again later.",
  mcrInvalidSellerId: "Invalid seller ID detected.", 
  mcrInvalidPage: "Invalid page detected",
  mcrErrSmartSaleFee: "Error: Could not fetch the Smart Sales Fee",
  mcrUploadMediaTimeout: "Media upload timeout on Mercari",

  // depop
  dpRelinkAccountRequired: "Re-link your Depop account.",
  dpAccountExpired: "Your Depop account is expired in Sidekick Tools. Please re-link your Depop account.",
  dpAccountNotFound: "Cannot find the linked Depop account.",
  dpLoginFailed: "Depop account login failed. Please try again.",
  dpTooManyLoginAttempts: "Too many Depop login attempts detected. Please try again in 24 hours.",
  dpGetClosetsFailed: "Failed to retrieve DepopItemCloset:",
  dpErrImageGet: "Failed to get Depop image.",
  dpRequireSMSVerifyCode: "MFA_REQUIRED",
  dpOTLSettingNotFound: "Cannot find your Depop OTL setting.",

  // ebay
  ebUserLinked: "You successfully linked your eBay account.",
  ebRelinkAccountRequired: "Your eBay account is expired. Please re-link your eBay account",
  ebAccountNotFound: "Cannot find your linked eBay account.",
  ebAccountExpired: "Your eBay account is expired in Sidekick Tools. Please re-link your eBay account.",
  ebUserNotFound: "Cannot find a registered user.",
  ebUserDeclined: "You have declined the permissions to access your eBay account.",
  ebZipCodeInvalid: "Invalid zip code detected.", 
  ebSkuNotValid: "An eBay offer with the same SKU value is already published. Please use another value or leave the field empty.",
  ebSkuNotValid2: "An eBay offer with the same SKU value is already available. Please use another value or leave the field empty.",
  ebShippingLocationInvalid: "Invalid shipping location detected.",
  ebSkuConflicted: "This appears to be a duplicate SKU.",
  ebVideoSizeLimit: "Maximum supported video size is 150 MB",
  ebVideoConvertFailed: "Failed to convert the video to mp4 format.",
  ebOTLSettingNotFound: "Cannot find your eBay OTL setting.",
  ebAccountSiteMismatch: "The linking eBay account does not match the selected country.",

  // kidizen
  kdAccountNotFound: "Cannot find a linked Kidizen account.",
  kdRelinkAccountRequired: "Re-link your Kidizen account.",
  kdAccountExpired: "Your Kidizen account is expired in Sidekick Tools. Please re-link your Kidizen account.",

  // grailed
  gdLoginFailed: "Grailed account login failed. Please double check your credentials.",
  gdAccountNotFound: "Cannot find the linked Grailed account.",
  gdRelinkAccountRequired: "Re-link your Grailed account.",
  gdAccountExpired: "Your Grailed account is expired in Sidekick Tools. Please re-link your Grailed account.",
  gdRelinkedAccountRetry: "Your Grailed account was expired and we just have re-linked it. Please try again",

  // vinted
  vdAccountAlreadyLinked: "Your Vinted account is already linked.",
  vdRelinkAccountRequired: "Re-link your Vinted account.",
  vdAccountExpired: "Your Vinted account is expired in Sidekick Tools. Please re-link your Vinted account.",
  vdAccountNotFound: "Cannot find a linked Vinted account",
  vdVerifyActivity: "Verify your activity",
  vdCANotavailable: "Vinted CA is not available for now.",
  vdInvalidCaptcha: "INVALID_RECAPTCHA",
  vdImageLimitReached: "You can upload up to 10 images",
  vdPublishLimitReached: "You are allowed to publish a maximum of 15 items on Vinted per day.",
  vdIncompleteTaxAddress: "Missing postal code detected. Please complete your shipping address on the official Vinted app and try again.",
  
  // etsy
  etAccountAlreadyLinked: "Your Etsy account is already linked",
  etAccountNotFound: "Cannot find the linked Etsy account",
  etAccountExpired: "Your Etsy account is expired in Sidekick Tools. Please re-link your Etsy account.",
  etRelinkAccountRequired: 'Re-link your Etsy account.',

  // shopify
  shLoginFailed: "Grailed account login failed. Please double check your credentials.",
  shAccountNotFound: "Cannot find the linked Grailed account.",
  shRelinkAccountRequired: "Re-link your Shopify account.",
  shAccountExpired: 'Your Shopify account is expired in Sidekick Tools. Please re-link your Shopify account.',
  shNotReady: "We are still under working on Shopify. Please try again later.",

  // whatnot
  wnEnableSMS: "You are required to enable the SMS verification first.",
  wnAccountNotFound: "Cannot find the linked Whatnot account",
  wnAccountExpired: "Your Whatnot account is expired in Sidekick Tools. Please re-link your Whatnot account.",
  wnErrImageGet: "Failed to get the Whatnot image",
  wnRelinkAccountRequired: "Re-link your Whatnot account.",
  wnCategoryNotFound: "Category not found.",
  wnItemNotFound: "Cannot find the item.",
  wnSessionExpired: "Session expired",

  //newly added
  proxyNotFound: "Proxy not found. Please try again a few minutes later.",
  proxyServiceUnavailable: 'The proxy server rejected the request with status code 503',
  vdInfoIncomplete: "Vinted information incomplete. You likely haven't added zip code in Vinted. Please add it and try again.",
  tagRemoveNotAllowed: "Removing the last active tag is not allowed. Please delete the inventory if it's not necessary.",

  // relisting
  retryRelisting: "Oops, something went wrong. We will try relisting this item again later.",
  invalidImageType: "Invalid image type.",

  // smart filling
  retrySmartFilling: "Something went wrong on the Smart filling. Please try again later.",
  correctDescPrompt: "Please upgrade your description prompt and try again.",
}