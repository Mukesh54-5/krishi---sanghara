import bcrypt from 'bcryptjs';
import { desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import {
  agricultureItems,
  farmerProfiles,
  recentlyViewedSchemes,
  schemeNotifications,
  schemes,
  users,
} from './schema.ts';
import {
  recordSchemeNotification,
  seedBaselineSchemeNotifications,
} from './notifications.ts';
import { INITIAL_AGRICULTURE_ITEMS, INITIAL_SCHEMES, type SeedAgricultureItem } from './seedData.ts';

let seedPromise: Promise<void> | null = null;
let seeded = false;

const DEPRECATED_SCHEME_SLUGS = [
  'karnataka-krishi-bhagya',
  'karnataka-krishi-yantradhare',
  'andaman-nicobar-agri-horticulture-scheme',
  'chandigarh-urban-agri-input-subsidy',
  'dnh-dd-farmer-welfare-mechanization',
  'delhi-soil-health-farmer-welfare',
  'jammu-kashmir-hadp-kisan-sathi',
  'jammu-kashmir-daksh-kisan-mission',
  'ladakh-winter-greenhouse-modi-scheme',
  'lakshadweep-coconut-organic-farming',
  'puducherry-farmer-crop-input-subsidy',
];

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
    const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of bKeys) {
      if (!Object.prototype.hasOwnProperty.call(aObj, key)) return false;
      if (!jsonDeepEqual(aObj[key], bObj[key])) return false;
    }
    return true;
  }
  return false;
}

async function deduplicateRecentlyViewedSchemes(): Promise<void> {
  try {
    const rows = await db
      .select({
        id: recentlyViewedSchemes.id,
        userId: recentlyViewedSchemes.userId,
        schemeId: recentlyViewedSchemes.schemeId,
        viewedAt: recentlyViewedSchemes.viewedAt,
      })
      .from(recentlyViewedSchemes)
      .orderBy(desc(recentlyViewedSchemes.viewedAt));

    const seenPairs = new Set<string>();
    const duplicateIds: number[] = [];
    for (const row of rows) {
      const pairKey = `${row.userId}:${row.schemeId}`;
      if (seenPairs.has(pairKey)) {
        duplicateIds.push(row.id);
      } else {
        seenPairs.add(pairKey);
      }
    }

    if (duplicateIds.length > 0) {
      const CHUNK = 25;
      for (let i = 0; i < duplicateIds.length; i += CHUNK) {
        await Promise.all(
          duplicateIds.slice(i, i + CHUNK).map((id) =>
            db.delete(recentlyViewedSchemes).where(eq(recentlyViewedSchemes.id, id))
          )
        );
      }
    }
  } catch (err) {
    console.warn('Recently viewed deduplication skipped:', err);
  }
}

async function runSeed() {
  const existingSchemes = await db
    .select({
      id: schemes.id,
      slug: schemes.slug,
      name: schemes.name,
      shortName: schemes.shortName,
      governmentLevel: schemes.governmentLevel,
      stateName: schemes.stateName,
      category: schemes.category,
      targetCategories: schemes.targetCategories,
      overview: schemes.overview,
      objectives: schemes.objectives,
      benefits: schemes.benefits,
      eligibilitySummary: schemes.eligibilitySummary,
      eligibilityRules: schemes.eligibilityRules,
      requiredDocuments: schemes.requiredDocuments,
      applicationProcedure: schemes.applicationProcedure,
      officialUrl: schemes.officialUrl,
      logoUrl: schemes.logoUrl,
      lastVerifiedDate: schemes.lastVerifiedDate,
      isPopular: schemes.isPopular,
    })
    .from(schemes);

  const existingMap = new Map<string, (typeof existingSchemes)[number]>();
  const duplicateSchemeIds: number[] = [];
  for (const row of existingSchemes) {
    if (existingMap.has(row.slug)) {
      duplicateSchemeIds.push(row.id);
    } else {
      existingMap.set(row.slug, row);
    }
  }

  for (const dupId of duplicateSchemeIds) {
    await db.delete(schemes).where(eq(schemes.id, dupId));
  }

  for (const deprecatedSlug of DEPRECATED_SCHEME_SLUGS) {
    if (existingMap.has(deprecatedSlug)) {
      await db.delete(schemes).where(eq(schemes.slug, deprecatedSlug));
      existingMap.delete(deprecatedSlug);
    }
  }

  const missingSchemes = INITIAL_SCHEMES.filter((item) => !existingMap.has(item.slug));
  const changedSchemes = INITIAL_SCHEMES.filter((item) => {
    const current = existingMap.get(item.slug);
    return (
      current &&
      (current.name !== item.name ||
        current.shortName !== item.shortName ||
        current.governmentLevel !== item.governmentLevel ||
        current.stateName !== item.stateName ||
        current.category !== item.category ||
        current.overview !== item.overview ||
        current.benefits !== item.benefits ||
        current.eligibilitySummary !== item.eligibilitySummary ||
        current.officialUrl !== item.officialUrl ||
        current.logoUrl !== item.logoUrl ||
        current.lastVerifiedDate !== item.lastVerifiedDate ||
        Boolean(current.isPopular) !== Boolean(item.isPopular) ||
        !jsonDeepEqual(current.targetCategories, item.targetCategories) ||
        !jsonDeepEqual(current.objectives, item.objectives) ||
        !jsonDeepEqual(current.eligibilityRules, item.eligibilityRules) ||
        !jsonDeepEqual(current.requiredDocuments, item.requiredDocuments) ||
        !jsonDeepEqual(current.applicationProcedure, item.applicationProcedure))
    );
  });

  const hadInitialSchemes = existingSchemes.length > 0;
  let insertedSchemeRows: Array<typeof schemes.$inferSelect> = [];
  let updatedSchemeRows: Array<typeof schemes.$inferSelect> = [];

  if (missingSchemes.length > 0) {
    insertedSchemeRows = await db
      .insert(schemes)
      .values(
        missingSchemes.map((item) => ({
          slug: item.slug,
          name: item.name,
          shortName: item.shortName,
          governmentLevel: item.governmentLevel,
          stateName: item.stateName,
          category: item.category,
          targetCategories: item.targetCategories,
          overview: item.overview,
          objectives: item.objectives,
          benefits: item.benefits,
          eligibilitySummary: item.eligibilitySummary,
          eligibilityRules: item.eligibilityRules,
          requiredDocuments: item.requiredDocuments,
          applicationProcedure: item.applicationProcedure,
          officialUrl: item.officialUrl,
          logoUrl: item.logoUrl,
          lastVerifiedDate: item.lastVerifiedDate,
          isPopular: item.isPopular,
        }))
      )
      .onConflictDoNothing({ target: schemes.slug })
      .returning();
  }

  if (changedSchemes.length > 0) {
    const CHUNK = 20;
    for (let i = 0; i < changedSchemes.length; i += CHUNK) {
      const updateResults = await Promise.all(
        changedSchemes.slice(i, i + CHUNK).map((item) =>
          db
            .update(schemes)
            .set({
              name: item.name,
              shortName: item.shortName,
              governmentLevel: item.governmentLevel,
              stateName: item.stateName,
              category: item.category,
              targetCategories: item.targetCategories,
              overview: item.overview,
              objectives: item.objectives,
              benefits: item.benefits,
              eligibilitySummary: item.eligibilitySummary,
              eligibilityRules: item.eligibilityRules,
              requiredDocuments: item.requiredDocuments,
              applicationProcedure: item.applicationProcedure,
              officialUrl: item.officialUrl,
              logoUrl: item.logoUrl,
              lastVerifiedDate: item.lastVerifiedDate,
              isPopular: item.isPopular,
            })
            .where(eq(schemes.slug, item.slug))
            .returning()
        )
      );
      updatedSchemeRows.push(...updateResults.flat());
    }
  }

  try {
    // Remove orphaned scheme notifications pointing to deleted schemes
    const liveSlugs = new Set([
      ...existingMap.keys(),
      ...INITIAL_SCHEMES.map((s) => s.slug),
    ]);
    try {
      const allNotifs = await db
        .select({
          id: schemeNotifications.id,
          schemeSlug: schemeNotifications.schemeSlug,
          eventKey: schemeNotifications.eventKey,
        })
        .from(schemeNotifications);

      const seenEventKeys = new Set<string>();
      const staleNotifIds: number[] = [];
      for (const n of allNotifs) {
        if (!liveSlugs.has(n.schemeSlug) || seenEventKeys.has(n.eventKey)) {
          staleNotifIds.push(n.id);
        } else {
          seenEventKeys.add(n.eventKey);
        }
      }
      for (const id of staleNotifIds) {
        await db.delete(schemeNotifications).where(eq(schemeNotifications.id, id));
      }
    } catch {
      // Ignore if notification tables use fallback store
    }

    if (!hadInitialSchemes) {
      await seedBaselineSchemeNotifications(db);
    } else {
      await seedBaselineSchemeNotifications(db);
      // Avoid emitting 60+ unread notification alerts during a bulk catalog expansion
      if (insertedSchemeRows.length <= 5 && updatedSchemeRows.length <= 5) {
        for (const inserted of insertedSchemeRows) {
          await recordSchemeNotification({
            targetDb: db,
            scheme: inserted,
            eventType: 'created',
            announcementDate: inserted.lastVerifiedDate,
            broadcast: false,
          });
        }
        for (const updated of updatedSchemeRows) {
          await recordSchemeNotification({
            targetDb: db,
            scheme: updated,
            eventType: 'updated',
            announcementDate: updated.lastVerifiedDate,
            broadcast: false,
          });
        }
      }
    }
  } catch (err) {
    console.warn('Scheme notification seed sync skipped:', err);
  }

  await syncAgricultureItems(db);
  await deduplicateRecentlyViewedSchemes();

  // Ensure demo admin account exists for project evaluation
  const adminEmail = 'admin@farmerportal.edu';
  const existingAdmin = await db
    .select()
    .from(users)
    .where(eq(users.email, adminEmail))
    .limit(1);

  if (existingAdmin.length === 0) {
    const hash = await bcrypt.hash('Admin@2026', 10);
    const [insertedAdmin] = await db
      .insert(users)
      .values({
        uid: 'local_admin_portal',
        email: adminEmail,
        fullName: 'Portal Administrator',
        mobileNumber: '9000000000',
        passwordHash: hash,
        role: 'admin',
      })
      .onConflictDoNothing({ target: users.email })
      .returning();

    if (insertedAdmin) {
      await db
        .insert(farmerProfiles)
        .values({
          userId: insertedAdmin.id,
          fullName: insertedAdmin.fullName,
          state: 'Karnataka',
          district: 'Bengaluru Urban',
          farmerCategory: 'Small (1-2 ha)',
          landHoldingAcres: '3.5',
          mainCrop: 'Ragi',
          irrigationAvailability: 'Borewell / Drip',
          farmingType: 'Mixed (Organic & Modern)',
        })
        .onConflictDoNothing({ target: farmerProfiles.userId });
    }
  }

  seeded = true;
}

function detailsEqual(
  a: Record<string, string> | null | undefined,
  b: Record<string, string>
): boolean {
  if (!a || typeof a !== 'object') return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of bKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function arraysEqual(a: string[] | null | undefined, b: string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  for (let i = 0; i < b.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function agricultureRowDiffers(
  dbRow: {
    section: string;
    title: string;
    subtitle: string;
    summary: string;
    imageUrl: string | null;
    details: Record<string, string> | null;
    highlights: string[] | null;
  },
  canonical: SeedAgricultureItem
): boolean {
  return (
    dbRow.section !== canonical.section ||
    dbRow.title !== canonical.title ||
    dbRow.subtitle !== canonical.subtitle ||
    dbRow.summary !== canonical.summary ||
    dbRow.imageUrl !== canonical.imageUrl ||
    !detailsEqual(dbRow.details, canonical.details) ||
    !arraysEqual(dbRow.highlights, canonical.highlights)
  );
}

export async function syncAgricultureItems(
  targetDb = db,
  canonicalItems: readonly SeedAgricultureItem[] = INITIAL_AGRICULTURE_ITEMS
): Promise<{ deleted: number; inserted: number; updated: number }> {
  const existingAgri = await targetDb
    .select({
      id: agricultureItems.id,
      slug: agricultureItems.slug,
      section: agricultureItems.section,
      title: agricultureItems.title,
      subtitle: agricultureItems.subtitle,
      summary: agricultureItems.summary,
      imageUrl: agricultureItems.imageUrl,
      details: agricultureItems.details,
      highlights: agricultureItems.highlights,
    })
    .from(agricultureItems);

  const canonicalSlugSet = new Set(canonicalItems.map((i) => i.slug));
  const existingAgriMap = new Map<string, (typeof existingAgri)[number]>();
  const duplicateAgriIds: number[] = [];
  for (const row of existingAgri) {
    if (existingAgriMap.has(row.slug)) {
      duplicateAgriIds.push(row.id);
    } else {
      existingAgriMap.set(row.slug, row);
    }
  }

  for (const dupId of duplicateAgriIds) {
    await targetDb.delete(agricultureItems).where(eq(agricultureItems.id, dupId));
  }

  const removedSlugs = Array.from(existingAgriMap.keys()).filter(
    (slug) => !canonicalSlugSet.has(slug)
  );

  if (removedSlugs.length > 0) {
    const CHUNK = 25;
    for (let i = 0; i < removedSlugs.length; i += CHUNK) {
      await Promise.all(
        removedSlugs.slice(i, i + CHUNK).map((slug) =>
          targetDb.delete(agricultureItems).where(eq(agricultureItems.slug, slug))
        )
      );
    }
    for (const slug of removedSlugs) {
      existingAgriMap.delete(slug);
    }
  }

  const missingAgri = canonicalItems.filter((i) => !existingAgriMap.has(i.slug));

  if (missingAgri.length > 0) {
    const INSERT_CHUNK = 100;
    for (let i = 0; i < missingAgri.length; i += INSERT_CHUNK) {
      const batch = missingAgri.slice(i, i + INSERT_CHUNK);
      await targetDb
        .insert(agricultureItems)
        .values(
          batch.map((item) => ({
            slug: item.slug,
            section: item.section,
            title: item.title,
            subtitle: item.subtitle,
            summary: item.summary,
            imageUrl: item.imageUrl,
            details: item.details,
            highlights: item.highlights,
          }))
        )
        .onConflictDoNothing({ target: agricultureItems.slug });
    }
  }

  const staleAgri = canonicalItems.filter((item) => {
    const dbItem = existingAgriMap.get(item.slug);
    return dbItem && agricultureRowDiffers(dbItem, item);
  });

  if (staleAgri.length > 0) {
    const CHUNK = 25;
    for (let i = 0; i < staleAgri.length; i += CHUNK) {
      await Promise.all(
        staleAgri.slice(i, i + CHUNK).map((item) =>
          targetDb
            .update(agricultureItems)
            .set({
              section: item.section,
              title: item.title,
              subtitle: item.subtitle,
              summary: item.summary,
              imageUrl: item.imageUrl,
              details: item.details,
              highlights: item.highlights,
            })
            .where(eq(agricultureItems.slug, item.slug))
        )
      );
    }
  }

  return {
    deleted: removedSlugs.length,
    inserted: missingAgri.length,
    updated: staleAgri.length,
  };
}

export async function ensureSeeded(): Promise<void> {
  if (seeded) return;
  if (!seedPromise) {
    seedPromise = runSeed().finally(() => {
      seedPromise = null;
    });
  }
  await seedPromise;
}
