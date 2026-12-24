"use strict";

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { getAllowedOrigins } = require("./runtime-config");
const { createSecureSalesService } = require("./services/secureSalesService");
const { createSecureReceivingService } = require("./services/secureReceivingService");
const { createLegacyStocktakingService } = require("./services/legacyStocktakingService");
const { createOpeningStockService } = require("./services/openingStockService");
const { createPriceChangeService } = require("./services/priceChangeService");
const { createLegacyPriceInitializationService } = require("./services/legacyPriceInitializationService");
const { createLegacyPackagingReviewService } = require("./services/legacyPackagingReviewService");
const { createCoordinatedLegacySaleService } = require("./services/coordinatedLegacySaleService");
const { createBasketCoordinatorService } = require("./services/basketCoordinatorService");

initializeApp();

const db = getFirestore();

const ALLOWED_ROLES = new Set(["admin", "manager", "sales", "storekeeper"]);
const ALLOWED_ORIGINS = getAllowedOrigins();
const DEFAULT_PASSWORD_SETUP_URL = ALLOWED_ORIGINS[0];
const secureSalesService = createSecureSalesService({ db, FieldValue, HttpsError });
const secureReceivingService = createSecureReceivingService({ db, FieldValue, HttpsError });
const legacyStocktakingService = createLegacyStocktakingService({ db, FieldValue, HttpsError });
const openingStockService = createOpeningStockService({ db, FieldValue, HttpsError });
const priceChangeService = createPriceChangeService({ db, FieldValue, HttpsError });
const legacyPriceInitializationService = createLegacyPriceInitializationService({ db, FieldValue, HttpsError });
const legacyPackagingReviewService = createLegacyPackagingReviewService({ db, FieldValue, HttpsError });
const coordinatedLegacySaleService = createCoordinatedLegacySaleService({ db, FieldValue, HttpsError });
const basketCoordinatorService = createBasketCoordinatorService({
  db, FieldValue, HttpsError, legacyService: coordinatedLegacySaleService,
  openingStockService
});

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeUsername(value) {
  return String(value || "").trim();
}

function ensureString(value, fieldName) {
  const normalized = String(value || "").trim();

  if (!normalized) {
    throw new HttpsError("invalid-argument", `${fieldName} is required.`);
  }

  return normalized;
}

function ensureRole(value) {
  const role = String(value || "").trim().toLowerCase();

  if (!ALLOWED_ROLES.has(role)) {
    throw new HttpsError("invalid-argument", "role must be one of admin, manager, sales, or storekeeper.");
  }

  return role;
}

function resolvePasswordSetupUrl(candidateUrl) {
  const normalizedUrl = String(candidateUrl || "").trim();

  if (!normalizedUrl) {
    return DEFAULT_PASSWORD_SETUP_URL;
  }

  try {
    const parsedUrl = new URL(normalizedUrl);

    if (!ALLOWED_ORIGINS.includes(parsedUrl.origin)) {
      throw new Error("origin-not-allowed");
    }

    return parsedUrl.toString();
  } catch (error) {
    throw new HttpsError("invalid-argument", "passwordSetupUrl must use an allowed application origin.");
  }
}

async function getCallerProfile(uid) {
  const snapshot = await db.collection("users").doc(uid).get();

  if (!snapshot.exists) {
    throw new HttpsError("permission-denied", "Caller profile not found.");
  }

  return {
    uid: snapshot.id,
    ...snapshot.data()
  };
}

async function ensureUniqueUsernameWithinUsers(username, existingUid = null) {
  if (!username) {
    return;
  }

  const snapshot = await db
    .collection("users")
    .where("username", "==", username)
    .limit(2)
    .get();

  const conflictingDoc = snapshot.docs.find((doc) => doc.id !== existingUid);

  if (conflictingDoc) {
    throw new HttpsError("already-exists", "A user with this username already exists.");
  }
}

async function findPendingUserByEmail(email) {
  const snapshot = await db
    .collection("users")
    .where("email", "==", email)
    .limit(5)
    .get();

  return snapshot.docs.find((doc) => doc.data()?.pendingAuthCreation === true) || null;
}

async function deletePendingUserDoc(snapshot) {
  if (!snapshot?.exists) {
    return;
  }

  await snapshot.ref.delete();
}

async function findUserDocsByEmail(email) {
  const snapshot = await db
    .collection("users")
    .where("email", "==", email)
    .limit(10)
    .get();

  return snapshot.docs;
}

async function hasAnyUserProfiles() {
  const snapshot = await db
    .collection("users")
    .limit(1)
    .get();

  return !snapshot.empty;
}

async function bootstrapFirstAdminProfile({ uid, userRecord, email }) {
  const fullName = userRecord.displayName || email;
  const adminProfile = {
    uid,
    fullName,
    email,
    username: "",
    role: "admin",
    active: true,
    pendingAuthCreation: false,
    authProvider: Array.isArray(userRecord.providerData) && userRecord.providerData.length > 0
      ? userRecord.providerData[0].providerId || "password"
      : "password",
    mustChangePassword: false,
    credentialSetupMode: null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    bootstrapMethod: "first_sign_in"
  };

  await db.collection("users").doc(uid).set(adminProfile, { merge: true });

  return {
    uid,
    ...adminProfile,
    createdAt: undefined,
    updatedAt: undefined
  };
}

function selectUserDocForMigration(userDocs = [], uid) {
  const matchingUidDoc = userDocs.find((doc) => doc.id === uid);

  if (matchingUidDoc) {
    return matchingUidDoc;
  }

  const pendingDoc = userDocs.find((doc) => doc.data()?.pendingAuthCreation === true);

  if (pendingDoc) {
    return pendingDoc;
  }

  if (userDocs.length === 1) {
    return userDocs[0];
  }

  return null;
}

exports.createStaffUser = onCall({ cors: ALLOWED_ORIGINS }, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "You must be signed in to create staff users.");
  }

  const callerProfile = await getCallerProfile(request.auth.uid);

  if (callerProfile.role !== "admin") {
    throw new HttpsError("permission-denied", "Only admin users can create staff accounts.");
  }

  const payload = request.data?.staff || {};
  const fullName = ensureString(payload.fullName, "fullName");
  const email = normalizeEmail(ensureString(payload.email, "email"));
  const username = normalizeUsername(payload.username);
  const pendingUserSnapshot = await findPendingUserByEmail(email);
  const role = ensureRole(payload.role);
  const active = payload.active !== false;
  const temporaryPassword = String(payload.temporaryPassword || "").trim();
  const passwordSetupUrl = resolvePasswordSetupUrl(payload.passwordSetupUrl);
  const credentialSetupMode = temporaryPassword ? "temporary_password" : "setup_link";
  const mustChangePassword = credentialSetupMode === "temporary_password";

  await ensureUniqueUsernameWithinUsers(username, pendingUserSnapshot?.id || null);

  let existingUser = null;

  try {
    existingUser = await getAuth().getUserByEmail(email);
  } catch (error) {
    if (error.code !== "auth/user-not-found") {
      logger.error("Failed to check existing auth user", error);
      throw new HttpsError("internal", "Unable to validate the target email address.");
    }
  }

  if (existingUser) {
    throw new HttpsError("already-exists", "A Firebase Auth user with this email already exists.");
  }

  const userRecord = await getAuth().createUser({
    email,
    password: temporaryPassword || undefined,
    displayName: fullName,
    disabled: !active
  });

  let passwordSetupLink = null;

  if (!temporaryPassword) {
    try {
      passwordSetupLink = await getAuth().generatePasswordResetLink(email, {
        url: passwordSetupUrl
      });
    } catch (error) {
      logger.error("Failed to generate password setup link", error);
      await getAuth().deleteUser(userRecord.uid);
      throw new HttpsError("internal", "Unable to generate the password setup link for this staff account.");
    }
  }

  const userDoc = {
    uid: userRecord.uid,
    fullName,
    email,
    username,
    role,
    active,
    pendingAuthCreation: false,
    authProvider: "password",
    mustChangePassword,
    credentialSetupMode,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    createdBy: {
      uid: callerProfile.uid,
      fullName: callerProfile.fullName || callerProfile.username || callerProfile.email || callerProfile.uid,
      email: callerProfile.email || "",
      role: callerProfile.role || "admin"
    }
  };

  await db.collection("users").doc(userRecord.uid).set(userDoc, { merge: true });
  await deletePendingUserDoc(pendingUserSnapshot);

  return {
    ok: true,
    user: {
      uid: userRecord.uid,
      fullName,
      email,
      username,
      role,
      active,
      pendingAuthCreation: false,
      mustChangePassword,
      credentialSetupMode,
      passwordSetupLink
    }
  };
});

exports.ensureSignedInUserProfile = onCall({ cors: ALLOWED_ORIGINS }, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "You must be signed in.");
  }

  const uid = request.auth.uid;
  const userRecord = await getAuth().getUser(uid);
  const email = normalizeEmail(userRecord.email);

  if (!email) {
    throw new HttpsError("failed-precondition", "Signed-in user does not have an email address.");
  }

  const canonicalRef = db.collection("users").doc(uid);
  const canonicalSnapshot = await canonicalRef.get();

  if (canonicalSnapshot.exists) {
    return {
      ok: true,
      user: {
        uid,
        ...canonicalSnapshot.data()
      }
    };
  }

  const userDocs = await findUserDocsByEmail(email);
  const sourceSnapshot = selectUserDocForMigration(userDocs, uid);

  if (!sourceSnapshot) {
    if (!(await hasAnyUserProfiles())) {
      const bootstrappedUser = await bootstrapFirstAdminProfile({ uid, userRecord, email });

      return {
        ok: true,
        user: bootstrappedUser
      };
    }

    throw new HttpsError(
      "not-found",
      "No matching Firestore user profile was found for this email. Ask an admin to create your staff profile first."
    );
  }

  const sourceData = sourceSnapshot.data() || {};
  const migratedDoc = {
    ...sourceData,
    uid,
    email,
    fullName: sourceData.fullName || userRecord.displayName || email,
    username: sourceData.username || "",
    active: sourceData.active !== false,
    pendingAuthCreation: false,
    updatedAt: FieldValue.serverTimestamp()
  };

  await canonicalRef.set(migratedDoc, { merge: true });

  if (sourceSnapshot.id !== uid) {
    await sourceSnapshot.ref.delete();
  }

  return {
    ok: true,
    user: {
      uid,
      ...migratedDoc,
      updatedAt: undefined
    }
  };
});

exports.clearRequiredPasswordChange = onCall({ cors: ALLOWED_ORIGINS }, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "You must be signed in.");
  }

  const userRef = db.collection("users").doc(request.auth.uid);
  const snapshot = await userRef.get();

  if (!snapshot.exists) {
    throw new HttpsError("not-found", "User profile not found.");
  }

  const currentUser = snapshot.data() || {};

  await userRef.set(
    {
      mustChangePassword: false,
      updatedAt: FieldValue.serverTimestamp()
    },
    { merge: true }
  );

  return {
    ok: true,
    user: {
      uid: request.auth.uid,
      ...currentUser,
      mustChangePassword: false
    }
  };
});

exports.quoteSecureSale = onCall({ cors: ALLOWED_ORIGINS }, async (request) => {
  return secureSalesService.quoteSecureSale(request);
});

exports.submitSecureSale = onCall({ cors: ALLOWED_ORIGINS }, async (request) => {
  return secureSalesService.submitSecureSale(request);
});

exports.receiveSecureStock = onCall({ cors: ALLOWED_ORIGINS }, async (request) => {
  return secureReceivingService.receiveSecureStock(request);
});
exports.updateProductPrices = onCall({ cors: ALLOWED_ORIGINS }, async (request) => {
  return priceChangeService.updateProductPrices(request);
});

exports.recordLegacyStockAdjustment = onCall({ cors: ALLOWED_ORIGINS }, async (request) => legacyStocktakingService.recordLegacyAdjustment(request));
exports.startWeeklyStocktake = onCall({ cors: ALLOWED_ORIGINS }, async (request) => legacyStocktakingService.startStocktake(request));
exports.saveWeeklyStocktakeCounts = onCall({ cors: ALLOWED_ORIGINS }, async (request) => legacyStocktakingService.saveCounts(request));
exports.evaluateWeeklyStocktake = onCall({ cors: ALLOWED_ORIGINS }, async (request) => legacyStocktakingService.evaluateStocktake(request));
exports.finaliseWeeklyStocktake = onCall({ cors: ALLOWED_ORIGINS }, async (request) => legacyStocktakingService.finaliseStocktake(request));
exports.updateWeeklyStocktakeSchedule = onCall({ cors: ALLOWED_ORIGINS }, async (request) => legacyStocktakingService.updateWeeklySchedule(request));

exports.configureOpeningStockProduct = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.configureProduct(request)
);
exports.quoteOpeningStockSale = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.quoteSale(request)
);
exports.submitOpeningStockSale = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.submitSale(request)
);
exports.startOpeningStockCount = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.startCount(request)
);
exports.cancelOpeningStockCount = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.cancelCount(request)
);
exports.confirmOpeningStockCount = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.confirmCount(request)
);
exports.previewOpeningStockReconciliation = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.previewReconciliation(request)
);
exports.confirmOpeningStockReconciliation = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.confirmReconciliation(request)
);

exports.submitVerifiedOpeningStockReceipt = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.submitVerifiedReceipt(request)
);

exports.approveVerifiedOpeningStockReceipt = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.approveVerifiedReceipt(request)
);
exports.checkProvisionalOpeningStockEligibility = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.provisionalEligibility(request)
);
exports.quoteProvisionalOpeningStockSale = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.quoteProvisionalSale(request)
);
exports.submitProvisionalOpeningStockSale = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.submitProvisionalSale(request)
);
// The read-only classifier reconciles cached POS cart metadata with the
// product/opening/provisional records before any confirmation is shown.
exports.quoteBasketCheckout = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => basketCoordinatorService.quoteBasketCheckout(request)
);
exports.submitLegacySale = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => coordinatedLegacySaleService.submitLegacySale(request)
);
exports.checkLegacyPosPrice = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => legacyPriceInitializationService.checkLegacyPosPrice(request)
);
exports.initializeLegacyProductPrice = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => legacyPriceInitializationService.initializeLegacyProductPrice(request)
);
exports.reviewLegacyProductPackaging = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => legacyPackagingReviewService.reviewLegacyProductPackaging(request)
);
// Coordinator documents are server-owned.  These narrowly scoped callables
// are the only way a cashier can create, resume, or discover their own attempt.
exports.quoteCoordinatedBasket = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => basketCoordinatorService.quoteCoordinatedBasket(request)
);
exports.confirmCoordinatedBasket = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => basketCoordinatorService.confirmCoordinatedBasket(request)
);
exports.submitCoordinatedBasket = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => basketCoordinatorService.submitCoordinatedBasket(request)
);
exports.cancelCoordinatedBasket = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => basketCoordinatorService.cancelCoordinatedBasket(request)
);
exports.getCoordinatedBasketAttempts = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => basketCoordinatorService.getCoordinatedBasketAttempts(request)
);
exports.reviewProvisionalOpeningStockProduct = onCall(
  { cors: ALLOWED_ORIGINS },
  async (request) => openingStockService.reviewProvisionalProduct(request)
);
