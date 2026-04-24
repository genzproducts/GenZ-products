const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
const https = require('https');

const app = express();
const port = process.env.PORT || 3000;

// Fail fast if DATABASE_URL is missing
if (!process.env.DATABASE_URL) {
  console.error('ERROR: DATABASE_URL environment variable is required');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false }
});

app.use(express.json());

// ============================================
// Lightweight Analytics Middleware
// ============================================

// Simple hash function for IP anonymization (SHA-256 truncated)
function hashIP(ip) {
  if (!ip) return null;
  // Simple hash for privacy - not cryptographic but enough for uniqueness
  let hash = 0;
  for (let i = 0; i < ip.length; i++) {
    const char = ip.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16);
}

// Track page view
async function trackPageView(path, referrer, userAgent, ip) {
  try {
    const ipHash = hashIP(ip);
    await pool.query(
      `INSERT INTO page_views (path, referrer, user_agent, ip_hash)
       VALUES ($1, $2, $3, $4)`,
      [path, referrer, userAgent, ipHash]
    );
  } catch (err) {
    // Silently fail - analytics should never break the app
    console.error('Analytics track error:', err.message);
  }
}

// Track email signup conversion
async function trackEmailSignup(email, source, referrer, ip) {
  try {
    const ipHash = hashIP(ip);
    await pool.query(
      `INSERT INTO email_signups (email, source, referrer, ip_hash)
       VALUES ($1, $2, $3, $4)`,
      [email.toLowerCase(), source, referrer, ipHash]
    );
  } catch (err) {
    console.error('Email signup track error:', err.message);
  }
}

// Analytics middleware - track page views for HTML pages (not API, not static)
app.use(async (req, res, next) => {
  // Only track GET requests to pages
  if (req.method !== 'GET') {
    return next();
  }

  const path = req.path;
  const referrer = req.headers.referer || req.headers.referrer || '';
  const userAgent = req.headers['user-agent'] || '';
  const ip = req.ip || req.connection?.remoteAddress || '';

  // Skip tracking for non-page requests
  const skipPaths = ['/health', '/api/', '.', 'favicon', 'robots.txt', 'sitemap.xml', '/og-image'];
  const shouldSkip = skipPaths.some(skip => path.startsWith(skip) || path === skip);

  if (!shouldSkip && !path.startsWith('/api/')) {
    // Fire and forget - don't block the request
    trackPageView(path, referrer, userAgent, ip);
  }

  next();
});

// Analytics API endpoint
app.get('/api/analytics', async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days) || 7, 30);

    // Daily unique visitors (by ip_hash, by day)
    const dailyVisitorsResult = await pool.query(`
      SELECT DATE(created_at) as date, COUNT(DISTINCT ip_hash) as visitors
      FROM page_views
      WHERE created_at >= NOW() - INTERVAL '${days} days'
      GROUP BY DATE(created_at)
      ORDER BY date DESC
    `);

    // Top pages
    const topPagesResult = await pool.query(`
      SELECT path, COUNT(*) as views
      FROM page_views
      WHERE created_at >= NOW() - INTERVAL '${days} days'
      GROUP BY path
      ORDER BY views DESC
      LIMIT 10
    `);

    // Top referrers
    const topReferrersResult = await pool.query(`
      SELECT referrer, COUNT(*) as visits
      FROM page_views
      WHERE created_at >= NOW() - INTERVAL '${days} days'
        AND referrer IS NOT NULL
        AND referrer != ''
      GROUP BY referrer
      ORDER BY visits DESC
      LIMIT 10
    `);

    // Email signups per day
    const emailSignupsResult = await pool.query(`
      SELECT DATE(created_at) as date, COUNT(*) as signups
      FROM email_signups
      WHERE created_at >= NOW() - INTERVAL '${days} days'
      GROUP BY DATE(created_at)
      ORDER BY date DESC
    `);

    // Total stats
    const totalStatsResult = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM page_views WHERE created_at >= NOW() - INTERVAL '${days} days') as total_page_views,
        (SELECT COUNT(DISTINCT ip_hash) FROM page_views WHERE created_at >= NOW() - INTERVAL '${days} days') as unique_visitors,
        (SELECT COUNT(*) FROM email_signups WHERE created_at >= NOW() - INTERVAL '${days} days') as total_signups
    `);

    res.json({
      success: true,
      period_days: days,
      total: {
        page_views: parseInt(totalStatsResult.rows[0].total_page_views),
        unique_visitors: parseInt(totalStatsResult.rows[0].unique_visitors),
        email_signups: parseInt(totalStatsResult.rows[0].total_signups)
      },
      daily_visitors: dailyVisitorsResult.rows.map(r => ({
        date: r.date,
        visitors: parseInt(r.visitors)
      })),
      top_pages: topPagesResult.rows.map(r => ({
        path: r.path,
        views: parseInt(r.views)
      })),
      top_referrers: topReferrersResult.rows.map(r => ({
        referrer: r.referrer,
        visits: parseInt(r.visits)
      })),
      email_signups: emailSignupsResult.rows.map(r => ({
        date: r.date,
        signups: parseInt(r.signups)
      }))
    });
  } catch (err) {
    console.error('Analytics API error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch analytics' });
  }
});

// Health check endpoint (required for Render)
// Note: Does NOT query database to allow Neon auto-suspend
app.get('/health', (req, res) => {
  res.json({ status: 'healthy' });
});

// Serve static files from public folder
// Note: public/og-image.png is a real PNG generated by scripts/gen-og-image.js
// index: false prevents express.static from serving index.html directly,
// so the app.get('/') route handler runs and injects featured products HTML
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Product data & templates
const { categories, products, getProductsByCategory, getProductsBySubcategory, getSubcategoriesForCategory, getProductById, getCategoryById, getFeaturedProducts } = require('./data/products');
const { shopPage } = require('./templates/shop');
const { productPage } = require('./templates/product');

// Blog data & templates
const { getAllBlogPosts, getBlogPostBySlug } = require('./data/blog-posts');
const { blogListPage, blogArticlePage } = require('./templates/blog');
const { layout } = require('./templates/layout');
const { amazonAffiliateBannerHtml } = require('./templates/amazon-banner');

// Map blog post slugs to relevant product categories for "Products Mentioned" section
function getRelatedProductsForBlog(slug) {
  const categoryMap = {
    'best-organic-products-on-amazon': ['wellness', 'body-care', 'home-essentials'],
    'non-toxic-household-products': ['home-essentials', 'body-care'],
    '10-sustainable-products-that-actually-work': ['sustainable-living', 'home-essentials'],
    'best-organic-supplements-for-gen-z-2026': ['wellness'],
    'how-to-switch-to-non-toxic-personal-care-products': ['body-care', 'wellness'],
    'eco-friendly-kitchen-essentials-beginners-guide': ['home-essentials', 'sustainable-living'],
    'best-organic-household-products': ['home-essentials', 'sustainable-living'],
    'best-organic-protein-powders-2026': ['wellness', 'fitness'],
    '10-everyday-products-loaded-with-microplastics': ['body-care', 'home-essentials'],
    'non-toxic-cleaning-products-that-actually-work': ['home-essentials'],
    'best-non-toxic-products-for-gen-z-2026': ['body-care', 'home-essentials', 'sustainable-living'],
    'non-toxic-organic-shampoo-conditioner-2026': ['body-care'],
    'l-reuteri-gut-microbe-mood-sleep-health': ['wellness'],
    'best-elderberry-supplements-for-immune-support': ['wellness'],
    'echinacea-benefits': ['wellness'],
    'best-reef-safe-non-toxic-sunscreens-2026': ['sun-care', 'sustainable-living'],
    'best-organic-mushroom-supplements-2026': ['wellness'],
    'goldenseal-benefits': ['wellness'],
    'truth-about-aluminum-in-deodorant': ['body-care'],
    'truth-about-deodorant-ingredients': ['body-care'],
    'how-to-read-ewg-ratings': ['body-care'],
    'truth-about-sunscreen': ['sun-care', 'body-care'],
    'forgotten-blue-methylene-blue': ['wellness'],
    'methylene-blue-timing-how-to-use': ['wellness'],
    'dirty-dozen-2026-why-washing-produce-matters': ['home-essentials', 'wellness']
  };

  const relevantCategories = categoryMap[slug] || [];
  let relatedProducts = [];

  for (const category of relevantCategories) {
    const productsInCategory = getProductsByCategory(category);
    relatedProducts = relatedProducts.concat(productsInCategory);
    if (relatedProducts.length >= 4) break;
  }

  return relatedProducts.slice(0, 4);
}

// Map product categories to related blog posts for "Related Articles" section
function getRelatedArticlesForProduct(categoryId) {
  const articleCategoryMap = {
    'body-care': ['truth-about-aluminum-in-deodorant', 'truth-about-deodorant-ingredients', 'how-to-read-ewg-ratings', 'how-to-switch-to-non-toxic-personal-care-products', 'non-toxic-organic-shampoo-conditioner-2026', 'best-non-toxic-products-for-gen-z-2026'],
    'oral-essentials': ['best-non-toxic-products-for-gen-z-2026', 'how-to-switch-to-non-toxic-personal-care-products'],
    'baby-gentle-care': ['best-non-toxic-products-for-gen-z-2026', 'how-to-switch-to-non-toxic-personal-care-products'],
    'home-essentials': ['non-toxic-household-products', 'best-organic-household-products', 'non-toxic-cleaning-products-that-actually-work', 'eco-friendly-kitchen-essentials-beginners-guide', 'dirty-dozen-2026-why-washing-produce-matters'],
    'wellness': ['best-organic-mushroom-supplements-2026', 'best-organic-supplements-for-gen-z-2026', 'l-reuteri-gut-microbe-mood-sleep-health', 'best-elderberry-supplements-for-immune-support', 'best-organic-protein-powders-2026', 'forgotten-blue-methylene-blue', 'methylene-blue-timing-how-to-use'],
    'sun-care': ['truth-about-sunscreen', 'best-reef-safe-non-toxic-sunscreens-2026', 'how-to-read-ewg-ratings'],
    'sustainable-living': ['10-sustainable-products-that-actually-work', 'eco-friendly-kitchen-essentials-beginners-guide', 'best-organic-household-products'],
    'makeup': ['how-to-switch-to-non-toxic-personal-care-products', 'best-non-toxic-products-for-gen-z-2026'],
    'fitness': ['best-organic-protein-powders-2026', 'best-organic-supplements-for-gen-z-2026']
  };

  const blogSlugs = articleCategoryMap[categoryId] || [];
  if (blogSlugs.length === 0) return [];

  const allPosts = getAllBlogPosts();
  return allPosts.filter(post => blogSlugs.includes(post.slug));
}

// Build featured products HTML for homepage injection
function buildFeaturedProductsHTML(featuredProducts) {
  const AFFILIATE_TAG = 'genzproduc07c-20';

  function stars(rating) {
    const full = Math.floor(rating);
    const half = rating - full >= 0.5 ? 1 : 0;
    const empty = 5 - full - half;
    return '★'.repeat(full) + (half ? '½' : '') + '☆'.repeat(empty);
  }

  function formatReviews(n) {
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return n.toString();
  }

  const cards = featuredProducts.map(p => {
    const badge = p.badges && p.badges[0] ? p.badges[0] : '';
    const affiliateUrl = `https://www.amazon.com/dp/${p.asin}?tag=${AFFILIATE_TAG}`;
    const detailUrl = `/product/${p.id}`;
    return `
      <div style="background:#fff;border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,0.07);overflow:hidden;display:flex;flex-direction:column;transition:transform 0.2s,box-shadow 0.2s;" onmouseover="this.style.transform='translateY(-4px)';this.style.boxShadow='0 8px 24px rgba(0,0,0,0.12)'" onmouseout="this.style.transform='';this.style.boxShadow='0 2px 12px rgba(0,0,0,0.07)'">
        <a href="${detailUrl}" style="display:block;position:relative;background:#f8fdf8;">
          <img src="${p.image}" alt="${p.name}" loading="lazy" style="width:100%;height:200px;object-fit:contain;padding:1rem;box-sizing:border-box;">
          ${badge ? `<span style="position:absolute;top:10px;left:10px;background:#16a34a;color:#fff;font-family:'Inter',sans-serif;font-size:0.65rem;font-weight:700;padding:0.25rem 0.6rem;border-radius:20px;letter-spacing:0.04em;text-transform:uppercase;">${badge}</span>` : ''}
        </a>
        <div style="padding:1rem 1.1rem 1.25rem;display:flex;flex-direction:column;flex:1;">
          <div style="font-family:'Inter',sans-serif;font-size:0.7rem;font-weight:600;color:#16a34a;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:0.3rem;">${p.brand}</div>
          <a href="${detailUrl}" style="font-family:'Inter',sans-serif;font-size:0.88rem;font-weight:600;color:#111827;text-decoration:none;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-bottom:0.5rem;">${p.name}</a>
          <div style="display:flex;align-items:center;gap:0.4rem;margin-bottom:0.75rem;">
            <span style="color:#f59e0b;font-size:0.8rem;letter-spacing:-0.5px;">${stars(p.rating)}</span>
            <span style="font-family:'Inter',sans-serif;font-size:0.72rem;color:#6b7280;">${p.rating} (${formatReviews(p.reviews)})</span>
          </div>
          <div style="margin-top:auto;display:flex;align-items:center;justify-content:space-between;">
            <span style="font-family:'Inter',sans-serif;font-size:1.1rem;font-weight:700;color:#111827;">$${p.price.toFixed(2)}</span>
            <a href="${detailUrl}" style="font-family:'Inter',sans-serif;font-size:0.78rem;font-weight:600;padding:0.45rem 0.9rem;border-radius:8px;background:#f0fdf4;color:#16a34a;text-decoration:none;border:1.5px solid #bbf7d0;transition:all 0.2s;" onmouseover="this.style.background='#16a34a';this.style.color='#fff';this.style.borderColor='#16a34a'" onmouseout="this.style.background='#f0fdf4';this.style.color='#16a34a';this.style.borderColor='#bbf7d0'">View on Amazon →</a>
          </div>
        </div>
      </div>`;
  }).join('');

  return `
    <style>
      @media (max-width: 768px) {
        .fp-grid { grid-template-columns: repeat(2, 1fr) !important; }
      }
      @media (max-width: 480px) {
        .fp-grid { grid-template-columns: 1fr !important; }
      }
    </style>
    <section style="background:#fafdf9;padding:3.5rem 1.5rem;">
      <div style="max-width:1100px;margin:0 auto;">
        <div style="text-align:center;margin-bottom:2.25rem;">
          <div style="display:inline-flex;align-items:center;gap:0.4rem;font-family:'Inter',sans-serif;font-size:0.72rem;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#16a34a;background:#f0fdf4;border:1px solid #bbf7d0;padding:0.35rem 0.85rem;border-radius:20px;margin-bottom:0.85rem;">
            ⭐ Top Picks
          </div>
          <h2 style="font-family:'Inter',sans-serif;font-size:1.8rem;font-weight:800;color:#111827;margin:0 0 0.5rem;">Featured Products</h2>
          <p style="font-family:'Inter',sans-serif;font-size:0.95rem;color:#6b7280;margin:0;">Our highest-rated organic picks, loved by thousands of customers</p>
        </div>
        <div class="fp-grid" style="display:grid;grid-template-columns:repeat(3,1fr);gap:1.5rem;">
          ${cards}
        </div>
        <div style="text-align:center;margin-top:2.5rem;">
          <a href="/shop" style="display:inline-flex;align-items:center;gap:0.5rem;font-family:'Inter',sans-serif;font-size:0.9rem;font-weight:700;padding:0.85rem 2rem;border-radius:12px;background:#16a34a;color:#fff;text-decoration:none;box-shadow:0 2px 8px rgba(22,163,74,0.25);transition:all 0.2s;" onmouseover="this.style.background='#15803d'" onmouseout="this.style.background='#16a34a'">Shop All Products →</a>
        </div>
      </div>
    </section>`;
}

// Build New Arrivals HTML for homepage injection
function buildNewArrivalsHTML(newProducts) {
  const AFFILIATE_TAG = 'genzproduc07c-20';

  function stars(rating) {
    const full = Math.floor(rating);
    const half = rating - full >= 0.5 ? 1 : 0;
    const empty = 5 - full - half;
    return '★'.repeat(full) + (half ? '½' : '') + '☆'.repeat(empty);
  }

  function formatReviews(n) {
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return n.toString();
  }

  const cards = newProducts.map(p => {
    const detailUrl = `/product/${p.id}`;
    return `
      <div style="background:#fff;border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,0.07);overflow:hidden;display:flex;flex-direction:column;transition:transform 0.2s,box-shadow 0.2s;" onmouseover="this.style.transform='translateY(-4px)';this.style.boxShadow='0 8px 24px rgba(0,0,0,0.12)'" onmouseout="this.style.transform='';this.style.boxShadow='0 2px 12px rgba(0,0,0,0.07)'">
        <a href="${detailUrl}" style="display:block;position:relative;background:#f8fdf8;">
          <img src="${p.image}" alt="${p.name}" loading="lazy" style="width:100%;height:200px;object-fit:contain;padding:1rem;box-sizing:border-box;">
          <span style="position:absolute;top:10px;left:10px;background:#0ea5e9;color:#fff;font-family:'Inter',sans-serif;font-size:0.65rem;font-weight:700;padding:0.25rem 0.6rem;border-radius:20px;letter-spacing:0.04em;text-transform:uppercase;">✦ New</span>
        </a>
        <div style="padding:1rem 1.1rem 1.25rem;display:flex;flex-direction:column;flex:1;">
          <div style="font-family:'Inter',sans-serif;font-size:0.7rem;font-weight:600;color:#16a34a;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:0.3rem;">${p.brand}</div>
          <a href="${detailUrl}" style="font-family:'Inter',sans-serif;font-size:0.88rem;font-weight:600;color:#111827;text-decoration:none;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-bottom:0.5rem;">${p.name}</a>
          <div style="display:flex;align-items:center;gap:0.4rem;margin-bottom:0.75rem;">
            <span style="color:#f59e0b;font-size:0.8rem;letter-spacing:-0.5px;">${stars(p.rating)}</span>
            <span style="font-family:'Inter',sans-serif;font-size:0.72rem;color:#6b7280;">${p.rating} (${formatReviews(p.reviews)})</span>
          </div>
          <div style="margin-top:auto;display:flex;align-items:center;justify-content:space-between;">
            <span style="font-family:'Inter',sans-serif;font-size:1.1rem;font-weight:700;color:#111827;">$${p.price.toFixed(2)}</span>
            <a href="${detailUrl}" style="font-family:'Inter',sans-serif;font-size:0.78rem;font-weight:600;padding:0.45rem 0.9rem;border-radius:8px;background:#f0fdf4;color:#16a34a;text-decoration:none;border:1.5px solid #bbf7d0;transition:all 0.2s;" onmouseover="this.style.background='#16a34a';this.style.color='#fff';this.style.borderColor='#16a34a'" onmouseout="this.style.background='#f0fdf4';this.style.color='#16a34a';this.style.borderColor='#bbf7d0'">View on Amazon →</a>
          </div>
        </div>
      </div>`;
  }).join('');

  return `
    <style>
      @media (max-width: 768px) {
        .na-grid { grid-template-columns: repeat(2, 1fr) !important; }
      }
      @media (max-width: 480px) {
        .na-grid { grid-template-columns: 1fr !important; }
      }
    </style>
    <section style="background:#f0f9ff;padding:3.5rem 1.5rem;">
      <div style="max-width:1100px;margin:0 auto;">
        <div style="text-align:center;margin-bottom:2.25rem;">
          <div style="display:inline-flex;align-items:center;gap:0.4rem;font-family:'Inter',sans-serif;font-size:0.72rem;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#0ea5e9;background:#e0f2fe;border:1px solid #bae6fd;padding:0.35rem 0.85rem;border-radius:20px;margin-bottom:0.85rem;">
            ✦ Just Added
          </div>
          <h2 style="font-family:'Inter',sans-serif;font-size:1.8rem;font-weight:800;color:#111827;margin:0 0 0.5rem;">New Arrivals</h2>
          <p style="font-family:'Inter',sans-serif;font-size:0.95rem;color:#6b7280;margin:0;">The latest additions to our curated organic collection</p>
        </div>
        <div class="na-grid" style="display:grid;grid-template-columns:repeat(3,1fr);gap:1.5rem;">
          ${cards}
        </div>
        <div style="text-align:center;margin-top:2.5rem;">
          <a href="/shop" style="display:inline-flex;align-items:center;gap:0.5rem;font-family:'Inter',sans-serif;font-size:0.9rem;font-weight:700;padding:0.85rem 2rem;border-radius:12px;background:#0ea5e9;color:#fff;text-decoration:none;box-shadow:0 2px 8px rgba(14,165,233,0.25);transition:all 0.2s;" onmouseover="this.style.background='#0284c7'" onmouseout="this.style.background='#0ea5e9'">Shop All Products →</a>
        </div>
      </div>
    </section>`;
}

// Build Clean Deodorant featured section HTML for homepage injection
function buildDeodorantSectionHTML(getProductByIdFn) {
  const AFFILIATE_TAG = 'genzproduc07c-20';

  const deodorantProducts = [
    {
      id: 'hygienelab-deodorant-sandalwood',
      displayName: 'HygieneLab Men\'s Sandalwood',
      description: 'Clean, smooth, and built for all-day odor protection without aluminum. Powered by essential oils and designed for daily use without irritation.',
      badges: ['EWG Verified', 'Aluminum-Free', '24+ Hour Odor Protection'],
    },
    {
      id: 'hygienelab-deodorant-unscented',
      displayName: 'HygieneLab Fragrance-Free',
      description: 'Perfect for sensitive skin. No fragrance, no irritation—just clean odor protection that works.',
      badges: ['EWG Verified', 'Unscented', 'Non-Toxic Formula'],
    },
    {
      id: 'hygienelab-deodorant-cedar-drift',
      displayName: 'HygieneLab Cedar Drift',
      description: 'A clean, woodsy scent with strong performance and zero harsh ingredients.',
      badges: ['EWG Verified', 'Aluminum-Free', 'Essential Oil Powered'],
    },
    {
      id: 'brixy-deodorant-all-scents-4pack',
      displayName: 'BRIXY Magnesium Deodorant',
      description: 'A modern upgrade to deodorant. Uses magnesium instead of baking soda for gentle, effective odor control.',
      badges: ['EWG Verified', 'Aluminum-Free', 'Baking Soda Free', 'Plastic-Free Packaging'],
    },
    {
      id: 'christophers-organics-peppermint-deodorant',
      displayName: 'Christopher\'s Organics Peppermint',
      description: 'Old-school, organic deodorant made with simple, trusted ingredients.',
      badges: ['USDA Organic', 'Fair Trade Ingredients', 'Clean + Traditional Formula'],
    },
    {
      id: 'christophers-organics-lavender-deodorant',
      displayName: 'Christopher\'s Organics Lavender',
      description: 'A calming, natural deodorant with a soft lavender scent.',
      badges: ['USDA Organic', 'Non-Toxic', 'Gentle on Skin'],
    },
    {
      id: 'attitude-deodorant-orange-leaves',
      displayName: 'ATTITUDE Orange Leaves (Plastic-Free)',
      description: 'A strong-performing deodorant with eco-friendly packaging and clean ingredients.',
      badges: ['EWG Verified', 'Aluminum-Free', 'Plastic-Free'],
    },
    {
      id: 'attitude-deodorant-unscented-plastic-free',
      displayName: 'ATTITUDE Unscented (Sensitive Skin)',
      description: 'For those who want zero fragrance but reliable odor protection.',
      badges: ['EWG Verified', 'Hypoallergenic', 'Gentle Formula'],
    },
    {
      id: 'attitude-deodorant-sage-rosemary',
      displayName: 'ATTITUDE Sage & Rosemary',
      description: 'A fresh herbal scent backed by clean, effective ingredients.',
      badges: ['EWG Verified', 'Aluminum-Free', 'Long-Lasting Protection'],
    },
    {
      id: 'attitude-deodorant-sandalwood-cedar',
      displayName: 'ATTITUDE Sandalwood & Cedar',
      description: 'A deeper, warm scent with strong everyday performance.',
      badges: ['EWG Verified', 'Vegan', 'Clean Ingredients'],
    },
    {
      id: 'purelygreat-deodorant-tea-tree',
      displayName: 'Purelygreat Tea Tree',
      description: 'Simple, effective, and minimal. Built for people who want clean without complexity.',
      badges: ['EWG Verified', 'Aluminum-Free', 'Paraben-Free', 'Travel Friendly'],
    },
  ];

  const cards = deodorantProducts.map(item => {
    const p = getProductByIdFn(item.id);
    if (!p) return '';
    const detailUrl = `/product/${p.id}`;
    const affiliateUrl = `https://www.amazon.com/dp/${p.asin}?tag=${AFFILIATE_TAG}`;
    const badgesHtml = item.badges.map(b =>
      `<span style="display:inline-flex;align-items:center;gap:0.3rem;font-family:'Inter',sans-serif;font-size:0.7rem;font-weight:600;color:#166534;background:#f0fdf4;border:1px solid #bbf7d0;padding:0.2rem 0.55rem;border-radius:20px;">✅ ${b}</span>`
    ).join('');
    return `
      <div style="background:#fff;border-radius:20px;box-shadow:0 2px 16px rgba(0,0,0,0.07);overflow:hidden;display:flex;flex-direction:column;transition:transform 0.2s,box-shadow 0.2s;border:1.5px solid #f0f9f0;" onmouseover="this.style.transform='translateY(-4px)';this.style.boxShadow='0 10px 32px rgba(22,163,74,0.12)'" onmouseout="this.style.transform='';this.style.boxShadow='0 2px 16px rgba(0,0,0,0.07)'">
        <a href="${detailUrl}" style="display:block;background:#f8fdf8;">
          <img src="${p.image}" alt="${item.displayName}" loading="lazy" style="width:100%;height:190px;object-fit:contain;padding:1.1rem;box-sizing:border-box;">
        </a>
        <div style="padding:1.1rem 1.25rem 1.4rem;display:flex;flex-direction:column;flex:1;gap:0.6rem;">
          <div style="font-family:'Inter',sans-serif;font-size:0.7rem;font-weight:700;color:#16a34a;text-transform:uppercase;letter-spacing:0.06em;">${p.brand}</div>
          <a href="${detailUrl}" style="font-family:'Inter',sans-serif;font-size:0.92rem;font-weight:700;color:#111827;text-decoration:none;line-height:1.4;">${item.displayName}</a>
          <p style="font-family:'Inter',sans-serif;font-size:0.82rem;color:#525252;line-height:1.6;margin:0;">${item.description}</p>
          <div style="display:flex;flex-wrap:wrap;gap:0.35rem;margin-top:0.25rem;">${badgesHtml}</div>
          <div style="margin-top:auto;padding-top:0.85rem;display:flex;align-items:center;justify-content:space-between;">
            <span style="font-family:'Inter',sans-serif;font-size:1.05rem;font-weight:700;color:#111827;">$${p.price.toFixed ? p.price.toFixed(2) : p.price}</span>
            <a href="${detailUrl}" style="font-family:'Inter',sans-serif;font-size:0.78rem;font-weight:700;padding:0.5rem 1rem;border-radius:10px;background:#16a34a;color:#fff;text-decoration:none;transition:background 0.2s;" onmouseover="this.style.background='#15803d'" onmouseout="this.style.background='#16a34a'">Shop Now →</a>
          </div>
        </div>
      </div>`;
  }).filter(Boolean).join('');

  return `
    <style>
      @media (max-width: 900px) { .deo-grid { grid-template-columns: repeat(2, 1fr) !important; } }
      @media (max-width: 480px) { .deo-grid { grid-template-columns: 1fr !important; } }
    </style>
    <!-- Intro Section -->
    <section style="background:#fff;padding:4rem 1.5rem 2rem;">
      <div style="max-width:800px;margin:0 auto;text-align:center;">
        <div style="display:inline-flex;align-items:center;gap:0.4rem;font-family:'Inter',sans-serif;font-size:0.72rem;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#16a34a;background:#f0fdf4;border:1px solid #bbf7d0;padding:0.35rem 0.9rem;border-radius:20px;margin-bottom:1rem;">
          🌿 Clean Personal Care
        </div>
        <h2 style="font-family:'Inter',sans-serif;font-size:clamp(1.75rem,3.5vw,2.5rem);font-weight:800;color:#111827;letter-spacing:-0.75px;line-height:1.15;margin:0 0 1.25rem;">Clean Deodorant That Actually Works</h2>
        <p style="font-family:'Inter',sans-serif;font-size:0.97rem;color:#525252;line-height:1.8;margin:0 0 2rem;max-width:720px;margin-left:auto;margin-right:auto;">Most deodorants don't just fight odor—they block your body's natural sweating process using aluminum. Your body was designed to sweat. It's how you regulate temperature and eliminate waste. That's why we only recommend aluminum-free, non-toxic deodorants that support your body instead of shutting it down. Every product below is carefully selected with a focus on safety, performance, and ingredient transparency—featuring trusted standards like Environmental Working Group (EWG Verified where applicable).</p>
        <a href="/shop/body-care/deodorant" style="display:inline-flex;align-items:center;gap:0.5rem;font-family:'Inter',sans-serif;font-size:0.92rem;font-weight:700;padding:0.9rem 2rem;border-radius:12px;background:#16a34a;color:#fff;text-decoration:none;box-shadow:0 4px 16px rgba(22,163,74,0.28);transition:all 0.2s;" onmouseover="this.style.background='#15803d';this.style.transform='translateY(-2px)'" onmouseout="this.style.background='#16a34a';this.style.transform=''">👉 Shop Clean Deodorants</a>
      </div>
    </section>
    <!-- Product Grid -->
    <section style="background:#f8fdf8;padding:2.5rem 1.5rem 3.5rem;">
      <div style="max-width:1200px;margin:0 auto;">
        <div class="deo-grid" style="display:grid;grid-template-columns:repeat(3,1fr);gap:1.5rem;">
          ${cards}
        </div>
      </div>
    </section>
    <!-- Closing CTA -->
    <section style="background:linear-gradient(135deg,#14532d 0%,#166534 100%);padding:4rem 1.5rem;">
      <div style="max-width:680px;margin:0 auto;text-align:center;">
        <h2 style="font-family:'Inter',sans-serif;font-size:clamp(1.6rem,3vw,2.25rem);font-weight:800;color:#fff;letter-spacing:-0.5px;line-height:1.2;margin:0 0 1rem;">Stop Blocking Your Body.<br>Start Supporting It.</h2>
        <p style="font-family:'Inter',sans-serif;font-size:0.97rem;color:rgba(255,255,255,0.75);line-height:1.8;margin:0 0 2rem;">Switching to aluminum-free deodorant isn't just a trend—it's a smarter way to care for your body. Clean ingredients. Real performance. No unnecessary chemicals.</p>
        <a href="/shop/body-care/deodorant" style="display:inline-flex;align-items:center;gap:0.5rem;font-family:'Inter',sans-serif;font-size:0.92rem;font-weight:700;padding:0.9rem 2.25rem;border-radius:12px;background:#4ade80;color:#14532d;text-decoration:none;box-shadow:0 4px 16px rgba(74,222,128,0.3);transition:all 0.2s;" onmouseover="this.style.background='#22c55e';this.style.transform='translateY(-2px)'" onmouseout="this.style.background='#4ade80';this.style.transform=''">👉 Shop All Clean Deodorants</a>
      </div>
    </section>`;
}

// Landing page with analytics beacon injected
app.get('/', (req, res) => {
  const slug = process.env.POLSIA_ANALYTICS_SLUG || '';
  const htmlPath = path.join(__dirname, 'public', 'index.html');

  if (fs.existsSync(htmlPath)) {
    let html = fs.readFileSync(htmlPath, 'utf8');
    // Inject the slug into the HTML
    html = html.replace('__POLSIA_SLUG__', slug);
    // Inject GA4 measurement ID (suppress script load if not configured)
    const ga4Id = process.env.GA4_MEASUREMENT_ID || '';
    if (!ga4Id) {
      html = html.replace('<script async src="https://www.googletagmanager.com/gtag/js?id=__GA4_ID__"></script>', '<!-- GA4 not configured - set GA4_MEASUREMENT_ID env var -->');
    }
    html = html.replace(/__GA4_ID__/g, ga4Id);
    // Inject featured products section - curated Best Sellers
    const featuredIds = ['flora-biome-probiotic', 'kitsch-shampoo-conditioner-sampler', 'beef-tallow-goat-milk-shampoo-conditioner'];
    const featuredCurated = featuredIds.map(id => getProductById(id)).filter(Boolean);
    const featured = featuredCurated.length >= 3 ? featuredCurated : getFeaturedProducts(3);
    html = html.replace('__FEATURED_PRODUCTS_HTML__', buildFeaturedProductsHTML(featured));
    // Inject New Arrivals section - last 9 products added to the catalog
    const newArrivals = products.slice(-9);
    html = html.replace('__NEW_ARRIVALS_HTML__', buildNewArrivalsHTML(newArrivals));
    // Inject Clean Deodorant featured section
    html = html.replace('__DEODORANT_SECTION_HTML__', buildDeodorantSectionHTML(getProductById));
    // Inject Amazon affiliate banner (below hero)
    html = html.replace('__AMAZON_BANNER__', amazonAffiliateBannerHtml);
    res.type('html').send(html);
  } else {
    res.json({ message: 'Hello from Polsia Instance!' });
  }
});

// Shop - All products
app.get('/shop', (req, res) => {
  const html = shopPage({
    products,
    categories,
    activeCategory: null,
    title: 'Shop All Products',
    description: 'Browse our curated collection of organic, non-GMO, and eco-friendly products.',
  });
  res.type('html').send(html);
});

// Shop - Deodorant collection (must come before /:category wildcard)
app.get('/shop/deodorant', (req, res) => {
  const deodorantProducts = products.filter(p =>
    p.name.toLowerCase().includes('deodorant')
  );

  const headerContent = `
    <div style="max-width:1100px;margin:0 auto;padding:2rem 2rem 0;">
      <!-- Ingredient highlights -->
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:1rem;margin-bottom:2rem;">
        <div style="background:#f0fdf4;border:1.5px solid #bbf7d0;border-radius:14px;padding:1.25rem 1.5rem;text-align:center;">
          <div style="font-size:1.5rem;margin-bottom:0.5rem;">🚫</div>
          <div style="font-weight:800;color:#14532d;font-size:0.95rem;margin-bottom:0.25rem;">Aluminum-Free</div>
          <div style="color:#166534;font-size:0.8rem;line-height:1.4;">No aluminum compounds that block sweat glands — all products listed here skip it entirely.</div>
        </div>
        <div style="background:#f0fdf4;border:1.5px solid #bbf7d0;border-radius:14px;padding:1.25rem 1.5rem;text-align:center;">
          <div style="font-size:1.5rem;margin-bottom:0.5rem;">🔬</div>
          <div style="font-weight:800;color:#14532d;font-size:0.95rem;margin-bottom:0.25rem;">EWG Verified Options</div>
          <div style="color:#166534;font-size:0.8rem;line-height:1.4;">Multiple products carry EWG Verified® certification — the strictest clean-ingredient standard in personal care.</div>
        </div>
        <div style="background:#f0fdf4;border:1.5px solid #bbf7d0;border-radius:14px;padding:1.25rem 1.5rem;text-align:center;">
          <div style="font-size:1.5rem;margin-bottom:0.5rem;">🌱</div>
          <div style="font-weight:800;color:#14532d;font-size:0.95rem;margin-bottom:0.25rem;">USDA Organic Picks</div>
          <div style="color:#166534;font-size:0.8rem;line-height:1.4;">Some brands hold USDA Certified Organic status — the gold standard for natural ingredient sourcing.</div>
        </div>
      </div>

      <!-- Comparison table -->
      <div style="background:#fff;border:1.5px solid #e5e7eb;border-radius:14px;overflow:hidden;margin-bottom:2rem;">
        <div style="background:#14532d;padding:0.85rem 1.5rem;">
          <div style="font-weight:700;color:white;font-size:0.9rem;">📊 Brand Comparison at a Glance</div>
        </div>
        <div style="overflow-x:auto;">
          <table style="width:100%;border-collapse:collapse;font-size:0.82rem;">
            <thead>
              <tr style="background:#f8fdf8;border-bottom:1.5px solid #e5e7eb;">
                <th style="text-align:left;padding:0.75rem 1rem;font-weight:700;color:#374151;">Brand</th>
                <th style="text-align:center;padding:0.75rem 1rem;font-weight:700;color:#374151;">EWG Verified</th>
                <th style="text-align:center;padding:0.75rem 1rem;font-weight:700;color:#374151;">USDA Organic</th>
                <th style="text-align:center;padding:0.75rem 1rem;font-weight:700;color:#374151;">Aluminum-Free</th>
                <th style="text-align:center;padding:0.75rem 1rem;font-weight:700;color:#374151;">Fragrance-Free Option</th>
              </tr>
            </thead>
            <tbody>
              <tr style="border-bottom:1px solid #f5f5f5;">
                <td style="padding:0.7rem 1rem;font-weight:600;color:#171717;">HygieneLab</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">❌</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
              </tr>
              <tr style="border-bottom:1px solid #f5f5f5;background:#fafafa;">
                <td style="padding:0.7rem 1rem;font-weight:600;color:#171717;">ATTITUDE</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">❌</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
              </tr>
              <tr style="border-bottom:1px solid #f5f5f5;">
                <td style="padding:0.7rem 1rem;font-weight:600;color:#171717;">Christopher's Organics</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">❌</td>
              </tr>
              <tr style="border-bottom:1px solid #f5f5f5;background:#fafafa;">
                <td style="padding:0.7rem 1rem;font-weight:600;color:#171717;">BRIXY</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">❌</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">❌</td>
              </tr>
              <tr>
                <td style="padding:0.7rem 1rem;font-weight:600;color:#171717;">Purelygreat</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">❌</td>
                <td style="text-align:center;padding:0.7rem;">✅</td>
                <td style="text-align:center;padding:0.7rem;">❌</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Blog post links -->
      <div style="background:#f8fdf8;border:1.5px solid #bbf7d0;border-radius:14px;padding:1.25rem 1.5rem;margin-bottom:2rem;">
        <div style="font-size:0.8rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#16a34a;margin-bottom:0.75rem;">📖 Want the full ingredient deep-dives?</div>
        <div style="display:flex;flex-direction:column;gap:0.4rem;">
          <a href="/blog/truth-about-aluminum-in-deodorant" style="color:#166534;font-size:0.9rem;font-weight:600;text-decoration:none;">→ The Truth About Aluminum in Deodorant (And What to Use Instead)</a>
          <a href="/blog/truth-about-deodorant-ingredients" style="color:#166534;font-size:0.9rem;font-weight:600;text-decoration:none;">→ The Truth About Deodorants: I Scanned Dozens… Here's What I Found</a>
          <a href="/blog/how-to-read-ewg-ratings" style="color:#166534;font-size:0.9rem;font-weight:600;text-decoration:none;">→ How to Read EWG Ratings (And Why They Matter)</a>
        </div>
      </div>
    </div>
    <style>
      @media(max-width:700px){
        .deo-highlights{grid-template-columns:1fr!important;}
      }
    </style>
  `;

  const html = shopPage({
    products: deodorantProducts,
    categories,
    activeCategory: 'body-care',
    activeSubcategory: 'deodorant',
    title: 'Clean Deodorants — Aluminum-Free, EWG Verified',
    description: 'Browse all aluminum-free, EWG Verified, and USDA Organic deodorant options. Every product vetted for clean ingredients — no aluminum, no parabens, no hidden fragrance.',
    headerContent,
  });
  res.type('html').send(html);
});

// Shop - Category + Subcategory (must come before /:category wildcard)
app.get('/shop/:category/:subcategory', (req, res) => {
  const cat = getCategoryById(req.params.category);
  if (!cat) {
    return res.status(404).type('html').send(shopPage({
      products: [],
      categories,
      activeCategory: null,
      title: 'Category Not Found',
      description: 'The category you are looking for does not exist.',
    }));
  }

  const subcats = cat.subcategories || [];
  const sub = subcats.find(s => s.id === req.params.subcategory);
  if (!sub) {
    // Fall back to full category page
    return res.redirect(`/shop/${cat.id}`);
  }

  const subcategoryProducts = getProductsBySubcategory(cat.id, sub.id);
  const html = shopPage({
    products: subcategoryProducts,
    categories,
    activeCategory: cat.id,
    activeSubcategory: sub.id,
    title: `${sub.name} — ${cat.name}`,
    description: `Shop clean, organic ${sub.name.toLowerCase()} products. ${cat.description}.`,
  });
  res.type('html').send(html);
});

// Shop - Category
app.get('/shop/:category', (req, res) => {
  const cat = getCategoryById(req.params.category);
  if (!cat) {
    return res.status(404).type('html').send(shopPage({
      products: [],
      categories,
      activeCategory: null,
      title: 'Category Not Found',
      description: 'The category you are looking for does not exist.',
    }));
  }

  const categoryProducts = getProductsByCategory(cat.id);
  const html = shopPage({
    products: categoryProducts,
    categories,
    activeCategory: cat.id,
    title: `${cat.name} Products`,
    description: `Organic and eco-friendly ${cat.name.toLowerCase()} products. ${cat.description}.`,
  });
  res.type('html').send(html);
});

// Categories browse page
app.get('/categories', (req, res) => {
  // Build product counts per category
  const countMap = {};
  products.forEach(p => {
    countMap[p.category] = (countMap[p.category] || 0) + 1;
  });

  const catCards = categories.map(cat => {
    const count = countMap[cat.id] || 0;
    // Pick up to 4 sample images from this category
    const catProducts = products.filter(p => p.category === cat.id).slice(0, 4);
    const sampleImgs = catProducts.map(p =>
      `<img src="${p.image}" alt="${p.name}" loading="lazy" style="width:50%;height:50%;object-fit:contain;padding:0.5rem;box-sizing:border-box;background:#f8fdf8;">`
    ).join('');

    return `
    <a href="/shop/${cat.id}" style="display:flex;flex-direction:column;background:#fff;border-radius:20px;border:1.5px solid #f5f5f5;overflow:hidden;text-decoration:none;color:inherit;transition:all 0.25s;" onmouseover="this.style.borderColor='#86efac';this.style.boxShadow='0 8px 32px rgba(22,163,74,0.10)';this.style.transform='translateY(-4px)'" onmouseout="this.style.borderColor='#f5f5f5';this.style.boxShadow='none';this.style.transform=''">
      <div style="display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;aspect-ratio:1;background:#f8fdf8;overflow:hidden;">
        ${sampleImgs || `<div style="grid-column:span 2;grid-row:span 2;display:flex;align-items:center;justify-content:center;font-size:4rem;">${cat.emoji}</div>`}
      </div>
      <div style="padding:1.25rem 1.35rem 1.5rem;">
        <div style="font-size:1.5rem;margin-bottom:0.5rem;">${cat.emoji}</div>
        <div style="font-family:'Inter',sans-serif;font-size:1rem;font-weight:800;color:#171717;margin-bottom:0.25rem;line-height:1.3;">${cat.name}</div>
        <div style="font-size:0.78rem;color:#737373;margin-bottom:0.85rem;line-height:1.5;">${cat.description}</div>
        <div style="display:flex;align-items:center;justify-content:space-between;">
          <span style="font-size:0.72rem;font-weight:700;color:#16a34a;background:#f0fdf4;border:1px solid #bbf7d0;padding:0.2rem 0.6rem;border-radius:100px;">${count} product${count !== 1 ? 's' : ''}</span>
          <span style="font-size:0.78rem;font-weight:700;color:#16a34a;">Browse →</span>
        </div>
      </div>
    </a>`;
  }).join('');

  const content = `
    <style>
      .categories-page { max-width:1100px;margin:0 auto;padding:3rem 2rem 5rem; }
      .categories-page-header { text-align:center;margin-bottom:3rem; }
      .categories-page-grid { display:grid;grid-template-columns:repeat(4,1fr);gap:1.5rem; }
      @media(max-width:900px) { .categories-page-grid { grid-template-columns:repeat(2,1fr); } }
      @media(max-width:480px) { .categories-page-grid { grid-template-columns:1fr; } }
    </style>
    <div class="categories-page">
      <div class="categories-page-header">
        <div style="display:inline-flex;align-items:center;gap:0.4rem;font-family:'Inter',sans-serif;font-size:0.72rem;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#16a34a;background:#f0fdf4;border:1px solid #bbf7d0;padding:0.35rem 0.85rem;border-radius:20px;margin-bottom:1rem;">
          🛍️ Browse by Category
        </div>
        <h1 style="font-family:'Inter',sans-serif;font-size:clamp(1.8rem,3.5vw,2.75rem);font-weight:800;color:#171717;letter-spacing:-1px;line-height:1.1;margin-bottom:0.75rem;">Shop by Category</h1>
        <p style="font-size:1rem;color:#737373;max-width:520px;margin:0 auto 1.5rem;line-height:1.7;">Discover ${products.length}+ curated organic, non-GMO, and eco-friendly products across ${categories.length} categories.</p>
        <a href="/shop" style="display:inline-flex;align-items:center;gap:0.4rem;font-family:'Inter',sans-serif;font-size:0.85rem;font-weight:700;color:#16a34a;background:#f0fdf4;border:1.5px solid #bbf7d0;padding:0.55rem 1.25rem;border-radius:10px;text-decoration:none;transition:all 0.2s;" onmouseover="this.style.background='#dcfce7'" onmouseout="this.style.background='#f0fdf4'">View All Products →</a>
      </div>
      <div class="categories-page-grid">
        ${catCards}
      </div>
    </div>
  `;

  const html = layout({
    title: 'Shop by Category',
    description: `Browse ${products.length}+ organic and eco-friendly products across ${categories.length} categories: protein, herbal remedies, organic food, household cleaning, personal care, and more.`,
    content,
    activeNav: 'categories',
    ogUrl: 'https://genzproducts.org/categories',
  });
  res.type('html').send(html);
});

// Product detail page
app.get('/product/:id', (req, res) => {
  const product = getProductById(req.params.id);
  if (!product) {
    return res.status(404).type('html').send(shopPage({
      products: getFeaturedProducts(8),
      categories,
      activeCategory: null,
      title: 'Product Not Found',
      description: 'The product you are looking for does not exist. Browse our full collection instead.',
    }));
  }

  // Related products: same category, excluding current product
  const related = getProductsByCategory(product.category)
    .filter(p => p.id !== product.id)
    .slice(0, 4);

  // Related articles: based on product category
  const relatedArticles = getRelatedArticlesForProduct(product.category);

  const html = productPage({
    product,
    relatedProducts: related,
    categories,
    relatedArticles,
  });
  res.type('html').send(html);
});

// Blog - Listing (static + DB posts combined)
app.get('/blog', async (req, res) => {
  try {
    const [staticPosts, dbPosts] = await Promise.all([
      Promise.resolve(getAllBlogPosts()),
      getDbBlogPosts(true)
    ]);
    // DB posts first (newest), then static, dedup by slug
    const slugMap = {};
    const combined = [...dbPosts, ...staticPosts].filter(p => {
      if (slugMap[p.slug]) return false;
      slugMap[p.slug] = true;
      return true;
    });
    // Sort newest-first by publishDate
    combined.sort((a, b) => new Date(b.publishDate) - new Date(a.publishDate));
    const html = blogListPage({ posts: combined });
    res.type('html').send(html);
  } catch (err) {
    console.error('Blog listing error:', err.message);
    const posts = getAllBlogPosts().slice().sort((a, b) => new Date(b.publishDate) - new Date(a.publishDate));
    res.type('html').send(blogListPage({ posts }));
  }
});

// Blog - Article (check DB first, fallback to static)
app.get('/blog/:slug', async (req, res) => {
  try {
    // Try DB first
    const dbPosts = await getDbBlogPosts(true);
    let post = dbPosts.find(p => p.slug === req.params.slug);

    // Fallback to static posts
    if (!post) {
      post = getBlogPostBySlug(req.params.slug);
    }

    if (!post) {
      return res.redirect('/blog');
    }

    const allPosts = [...dbPosts, ...getAllBlogPosts()];
    const deduped = [];
    const seen = new Set();
    allPosts.forEach(p => {
      if (!seen.has(p.slug) && p.slug !== post.slug) {
        seen.add(p.slug);
        deduped.push(p);
      }
    });
    const relatedPosts = deduped.slice(0, 2);
    const relatedProducts = getRelatedProductsForBlog(post.slug);
    const html = blogArticlePage({ post, relatedPosts, relatedProducts });
    res.type('html').send(html);
  } catch (err) {
    console.error('Blog article error:', err.message);
    const post = getBlogPostBySlug(req.params.slug);
    if (!post) return res.redirect('/blog');
    const html = blogArticlePage({ post, relatedPosts: [], relatedProducts: getRelatedProductsForBlog(post.slug) });
    res.type('html').send(html);
  }
});


// Gut Reset Guide — Lead Magnet Page
app.get('/gut-reset-guide', (req, res) => {
  const AFFILIATE_TAG = 'genzproduc07c-20';
  const html = layout({
    title: 'Gut Reset Guide: 3 Simple Ways to Rebuild Your Microbiome',
    description: 'A simple, science-backed guide to restoring beneficial gut bacteria — with no complicated supplements. Includes the 3 most effective strategies and the exact products to start with.',
    ogUrl: 'https://genzproducts.org/gut-reset-guide',
    content: `
    <style>
      .guide-hero { background: linear-gradient(160deg, #f0fdf4 0%, #ffffff 70%); padding: 5rem 2rem 4rem; text-align: center; border-bottom: 1px solid #f0fdf4; }
      .guide-hero-inner { max-width: 720px; margin: 0 auto; }
      .guide-badge { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.7rem; font-weight: 700; text-transform: uppercase; letter-spacing: 2px; color: #16a34a; background: #f0fdf4; border: 1px solid #bbf7d0; padding: 0.4rem 1rem; border-radius: 100px; margin-bottom: 1.5rem; }
      .guide-hero h1 { font-size: clamp(1.9rem, 4vw, 3rem); font-weight: 800; color: #171717; letter-spacing: -1.5px; line-height: 1.1; margin-bottom: 1.25rem; }
      .guide-hero h1 .green { color: #16a34a; }
      .guide-hero-sub { font-size: 1.05rem; color: #525252; max-width: 540px; margin: 0 auto 2.5rem; line-height: 1.7; }
      .guide-trust { display: flex; justify-content: center; gap: 1.5rem; flex-wrap: wrap; margin-bottom: 2.5rem; }
      .guide-trust-item { font-size: 0.82rem; font-weight: 600; color: #404040; display: flex; align-items: center; gap: 0.4rem; }
      .guide-trust-check { width: 18px; height: 18px; background: #16a34a; color: white; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 0.6rem; font-weight: 800; flex-shrink: 0; }

      .guide-steps { max-width: 800px; margin: 0 auto; padding: 4rem 2rem; }
      .guide-step { background: white; border: 1.5px solid #f5f5f5; border-radius: 20px; padding: 2.5rem; margin-bottom: 2rem; transition: box-shadow 0.2s, border-color 0.2s; }
      .guide-step:hover { border-color: #bbf7d0; box-shadow: 0 8px 32px rgba(22,163,74,0.08); }
      .guide-step-number { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; background: #16a34a; color: white; border-radius: 50%; font-weight: 800; font-size: 0.9rem; margin-bottom: 1.25rem; }
      .guide-step h2 { font-size: 1.35rem; font-weight: 800; color: #171717; letter-spacing: -0.5px; margin-bottom: 0.75rem; }
      .guide-step p { font-size: 1rem; color: #525252; line-height: 1.8; margin-bottom: 1rem; }
      .guide-step p:last-of-type { margin-bottom: 0; }
      .guide-product-link { display: inline-flex; align-items: center; gap: 0.5rem; font-size: 0.88rem; font-weight: 700; color: #16a34a; background: #f0fdf4; border: 1.5px solid #bbf7d0; padding: 0.6rem 1.25rem; border-radius: 10px; text-decoration: none; margin-top: 1.25rem; transition: all 0.2s; }
      .guide-product-link:hover { background: #16a34a; color: white; border-color: #16a34a; }

      .guide-optin { background: #14532d; color: white; padding: 4rem 2rem; text-align: center; }
      .guide-optin-inner { max-width: 560px; margin: 0 auto; }
      .guide-optin-label { font-size: 0.68rem; font-weight: 700; text-transform: uppercase; letter-spacing: 2px; color: #4ade80; margin-bottom: 0.75rem; }
      .guide-optin h2 { font-size: clamp(1.5rem, 3vw, 2rem); font-weight: 800; color: white; letter-spacing: -0.5px; margin-bottom: 0.75rem; }
      .guide-optin p { font-size: 0.95rem; color: rgba(255,255,255,0.65); line-height: 1.7; margin-bottom: 1.5rem; }
      .guide-optin .checklist { list-style: none; padding: 0; margin: 0 0 1.75rem; display: flex; flex-direction: column; gap: 0.5rem; text-align: left; display: inline-block; }
      .guide-optin .checklist li { font-size: 0.9rem; color: rgba(255,255,255,0.8); display: flex; align-items: center; gap: 0.5rem; }
      .guide-optin .checklist li::before { content: '✔'; color: #4ade80; font-weight: 700; flex-shrink: 0; }
      .guide-optin-form { display: flex; gap: 0.75rem; flex-wrap: wrap; max-width: 480px; margin: 0 auto; }
      .guide-optin-form input[type="email"] { flex: 1; min-width: 200px; padding: 0.9rem 1rem; border-radius: 10px; border: 1.5px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.08); color: white; font-family: inherit; font-size: 0.9rem; outline: none; }
      .guide-optin-form input[type="email"]::placeholder { color: rgba(255,255,255,0.4); }
      .guide-optin-form input[type="email"]:focus { border-color: #4ade80; }
      .guide-optin-form button { padding: 0.9rem 1.75rem; border-radius: 10px; border: none; background: #22c55e; color: white; font-family: inherit; font-size: 0.9rem; font-weight: 700; cursor: pointer; transition: background 0.2s; white-space: nowrap; }
      .guide-optin-form button:hover { background: #4ade80; }
      .guide-optin-form button:disabled { opacity: 0.6; cursor: not-allowed; }
      .guide-optin-msg { margin-top: 1rem; font-size: 0.88rem; font-weight: 600; min-height: 1.5rem; }

      @media(max-width:600px) {
        .guide-trust { gap: 0.85rem; }
        .guide-steps { padding: 3rem 1.25rem; }
        .guide-step { padding: 1.75rem 1.25rem; }
        .guide-optin-form { flex-direction: column; }
        .guide-optin-form input[type="email"], .guide-optin-form button { width: 100%; }
      }
    </style>

    <!-- HERO -->
    <section class="guide-hero">
      <div class="guide-hero-inner">
        <div class="guide-badge">🦠 Free Gut Reset Guide</div>
        <h1>Gut Reset Guide:<br><span class="green">3 Simple Ways</span> to Rebuild<br>Your Microbiome</h1>
        <p class="guide-hero-sub">No complicated supplements. No 30-day elimination diets. Just the most effective, science-backed steps to restore your gut bacteria — starting today.</p>
        <div class="guide-trust">
          <span class="guide-trust-item"><span class="guide-trust-check">✓</span> Easy to follow</span>
          <span class="guide-trust-item"><span class="guide-trust-check">✓</span> Backed by science</span>
          <span class="guide-trust-item"><span class="guide-trust-check">✓</span> No complicated supplements</span>
        </div>
        <a href="#optin" style="display:inline-flex;align-items:center;gap:0.5rem;font-size:0.95rem;font-weight:700;padding:0.9rem 2.25rem;border-radius:12px;background:#16a34a;color:white;text-decoration:none;box-shadow:0 4px 16px rgba(22,163,74,0.3);transition:all 0.2s;" onmouseover="this.style.background='#15803d'" onmouseout="this.style.background='#16a34a'">Get It Free →</a>
      </div>
    </section>

    <!-- 3 STEPS -->
    <section class="guide-steps">
      <div style="text-align:center;margin-bottom:3rem;">
        <div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:3px;color:#16a34a;margin-bottom:0.6rem;">The Guide</div>
        <h2 style="font-size:clamp(1.5rem,3vw,2.25rem);font-weight:800;color:#171717;letter-spacing:-0.75px;margin-bottom:0.5rem;">3 Steps to Reset Your Gut</h2>
        <p style="font-size:1rem;color:#737373;max-width:500px;margin:0 auto;">Follow these in order. You don't need all three at once — start with Step 1 and add from there.</p>
      </div>

      <!-- Step 1 -->
      <div class="guide-step">
        <div class="guide-step-number">1</div>
        <h2>Feed Your Microbiome: Add Prebiotics First</h2>
        <p>Most people jump straight to probiotics — but if you don't have the right food for beneficial bacteria to thrive on, they won't last. Prebiotics are the fuel your gut flora needs to colonize and multiply.</p>
        <p><strong>What to do:</strong> Add a prebiotic fiber supplement (like inulin or FOS) to your morning routine. Start with a small dose (1–2g) and increase gradually to avoid gas. Mix into water, coffee, or a smoothie — it has minimal flavor.</p>
        <p>Inulin fiber feeds <em>Bifidobacterium</em> and <em>Lactobacillus</em> species — the beneficial bacteria most depleted by antibiotics and processed food. Studies show it can increase beneficial bacteria populations within 2 weeks.</p>
        <a href="/product/micro-ingredients-organic-inulin-fos-fiber-powder" class="guide-product-link">→ Shop Organic Inulin FOS Fiber Powder</a>
      </div>

      <!-- Step 2 -->
      <div class="guide-step">
        <div class="guide-step-number">2</div>
        <h2>Restore Beneficial Bacteria: The Right Probiotic Matters</h2>
        <p>Not all probiotics are created equal. Most commercial yogurts have been pasteurized, killing the bacteria. Most probiotic supplements have too few strains or colony-forming units to make a real difference.</p>
        <p><strong>What to do:</strong> Choose a multi-strain probiotic with at least 10 billion CFU, containing both <em>Lactobacillus</em> and <em>Bifidobacterium</em> strains. Take it consistently for 30 days alongside your prebiotic fiber (Step 1) for best results.</p>
        <p>Your gut is home to trillions of microorganisms. A quality probiotic — taken consistently — can shift the balance toward beneficial species, improving digestion, reducing inflammation, and supporting mood and sleep via the gut-brain axis.</p>
        <a href="/product/flora-biome-probiotic" class="guide-product-link">→ Shop Flora Biome Probiotic</a>
      </div>

      <!-- Step 3 -->
      <div class="guide-step">
        <div class="guide-step-number">3</div>
        <h2>Ferment for Gut Power: The L. reuteri Method</h2>
        <p>This is the step most gut guides skip — and it's potentially the most powerful. <em>Lactobacillus reuteri</em> was once found in virtually every human gut. Modern diet and antibiotic use have largely eliminated it from the population.</p>
        <p><strong>What to do:</strong> Make L. reuteri yogurt at home using a high-CFU L. reuteri probiotic as a starter culture. Fermented at 100°F for 36 hours, it produces yogurt with hundreds of billions of CFU per serving — many times more than any store-bought product.</p>
        <p>L. reuteri produces oxytocin (the bonding hormone), supports skin health, and has demonstrated remarkable effects on gut healing in clinical studies. It takes about 30 minutes of prep and a yogurt maker or Instant Pot.</p>
        <a href="/blog/the-lost-gut-microbe" class="guide-product-link" style="margin-right:0.75rem;">→ Read: The Lost Gut Microbe</a>
        <a href="/shop/wellness/supplements" class="guide-product-link" style="background:white;">→ Shop Probiotics</a>
      </div>
    </section>

    <!-- OPT-IN FORM -->
    <section class="guide-optin" id="optin">
      <div class="guide-optin-inner">
        <div class="guide-optin-label">Free Guide</div>
        <h2>Fix Your Gut Naturally<br>(Without Guesswork)</h2>
        <p>Get this simple gut reset guide + the exact method to restore beneficial bacteria.</p>
        <ul class="checklist">
          <li>Easy to follow</li>
          <li>Backed by science</li>
          <li>No complicated supplements</li>
        </ul>
        <form class="guide-optin-form" id="guideOptinForm" onsubmit="return handleGuideOptin(event)">
          <input type="email" name="email" placeholder="Enter your email to get it instantly" required autocomplete="email">
          <button type="submit" id="guideOptinBtn">Get the Guide 👇</button>
        </form>
        <div class="guide-optin-msg" id="guideOptinMsg"></div>
      </div>
    </section>

    <script>
    async function handleGuideOptin(e) {
      e.preventDefault();
      var form = document.getElementById('guideOptinForm');
      var btn = document.getElementById('guideOptinBtn');
      var msg = document.getElementById('guideOptinMsg');
      btn.disabled = true; btn.textContent = 'Sending...';
      msg.style.cssText = '';
      try {
        var res = await fetch('/api/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: form.email.value, source: 'gut_reset_guide' })
        });
        var data = await res.json();
        if (data.success) {
          msg.style.cssText = 'color:#4ade80;font-size:0.95rem;font-weight:700;margin-top:1rem;';
          msg.textContent = '✅ ' + (data.is_new ? 'Check your inbox — guide sent! 🎉' : "You're already on the list! Check your inbox.");
          form.style.display = 'none';
          if (typeof fbq !== 'undefined') fbq('track', 'Lead');
          if (typeof gtag !== 'undefined') gtag('event', 'generate_lead', { event_category: 'gut_reset_guide', method: 'guide_page' });
        } else {
          msg.style.cssText = 'color:#fca5a5;font-size:0.88rem;margin-top:1rem;';
          msg.textContent = data.message || 'Something went wrong. Try again.';
          btn.disabled = false; btn.textContent = 'Get the Guide 👇';
        }
      } catch(err) {
        msg.style.cssText = 'color:#fca5a5;font-size:0.88rem;margin-top:1rem;';
        msg.textContent = 'Network error. Try again.';
        btn.disabled = false; btn.textContent = 'Get the Guide 👇';
      }
      return false;
    }
    </script>
    `,
  });
  res.type('html').send(html);
});

// Clean Product List — Lead Magnet Page (noindex, email-only)
app.get('/clean-product-list', (req, res) => {
  const AFFILIATE_TAG = 'genzproduc07c-20';
  const html = layout({
    title: 'Top 25 Clean, Non-Toxic Products (No Microplastics)',
    description: 'A curated list of clean, non-toxic products that avoid harmful chemicals, unnecessary additives, and microplastics — so you don\'t have to guess.',
    ogUrl: 'https://genzproducts.org/clean-product-list',
    headExtra: '<meta name="robots" content="noindex">',
    content: `
    <style>
      .cpl-hero { background: linear-gradient(160deg, #f0fdf4 0%, #ffffff 65%); padding: 4.5rem 2rem 3.5rem; text-align: center; border-bottom: 1px solid #f0fdf4; }
      .cpl-hero-inner { max-width: 680px; margin: 0 auto; }
      .cpl-badge { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.68rem; font-weight: 700; text-transform: uppercase; letter-spacing: 2px; color: #16a34a; background: #f0fdf4; border: 1px solid #bbf7d0; padding: 0.4rem 1rem; border-radius: 100px; margin-bottom: 1.5rem; }
      .cpl-hero h1 { font-size: clamp(1.75rem, 4vw, 2.75rem); font-weight: 800; color: #171717; letter-spacing: -1.5px; line-height: 1.1; margin-bottom: 1.1rem; }
      .cpl-hero-sub { font-size: 1.05rem; color: #525252; max-width: 520px; margin: 0 auto; line-height: 1.7; }

      .cpl-body { max-width: 820px; margin: 0 auto; padding: 3.5rem 2rem 5rem; }

      .cpl-section-header { margin-bottom: 1.5rem; margin-top: 3rem; }
      .cpl-section-header:first-child { margin-top: 0; }
      .cpl-section-emoji { font-size: 1.5rem; margin-bottom: 0.4rem; }
      .cpl-section-label { font-size: 0.68rem; font-weight: 700; text-transform: uppercase; letter-spacing: 3px; color: #16a34a; margin-bottom: 0.3rem; }
      .cpl-section-title { font-size: 1.3rem; font-weight: 800; color: #171717; letter-spacing: -0.5px; }

      .cpl-product-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 1.25rem; }

      .cpl-product-card { display: flex; gap: 1.1rem; align-items: flex-start; background: #fff; border: 1.5px solid #f5f5f5; border-radius: 16px; padding: 1.25rem; transition: border-color 0.2s, box-shadow 0.2s; text-decoration: none; color: inherit; }
      .cpl-product-card:hover { border-color: #bbf7d0; box-shadow: 0 6px 24px rgba(22,163,74,0.09); }
      .cpl-product-card.coming-soon { cursor: default; opacity: 0.65; }
      .cpl-product-card.coming-soon:hover { border-color: #f5f5f5; box-shadow: none; }

      .cpl-product-img { width: 76px; height: 76px; border-radius: 10px; object-fit: cover; background: #f5f5f5; flex-shrink: 0; }
      .cpl-product-img-placeholder { width: 76px; height: 76px; border-radius: 10px; background: #f0fdf4; border: 1.5px dashed #bbf7d0; display: flex; align-items: center; justify-content: center; font-size: 1.5rem; flex-shrink: 0; }

      .cpl-product-info { flex: 1; min-width: 0; }
      .cpl-product-name { font-size: 0.92rem; font-weight: 700; color: #171717; margin-bottom: 0.25rem; line-height: 1.35; }
      .cpl-product-desc { font-size: 0.8rem; color: #737373; line-height: 1.5; margin-bottom: 0.5rem; }
      .cpl-product-cta { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.75rem; font-weight: 700; color: #16a34a; }
      .cpl-product-cta-cs { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.75rem; font-weight: 700; color: #a3a3a3; background: #f5f5f5; padding: 0.3rem 0.75rem; border-radius: 100px; }

      .cpl-closing { background: #f0fdf4; border: 1.5px solid #bbf7d0; border-radius: 20px; padding: 2.5rem 2rem; text-align: center; margin-top: 3.5rem; }
      .cpl-closing-icon { font-size: 2rem; margin-bottom: 0.75rem; }
      .cpl-closing-title { font-size: 1.2rem; font-weight: 800; color: #171717; letter-spacing: -0.5px; margin-bottom: 0.75rem; }
      .cpl-closing-text { font-size: 0.95rem; color: #525252; line-height: 1.7; }

      @media (max-width: 640px) {
        .cpl-hero { padding: 3.5rem 1.25rem 2.75rem; }
        .cpl-body { padding: 2.5rem 1.25rem 4rem; }
        .cpl-product-grid { grid-template-columns: 1fr; }
        .cpl-product-card { padding: 1rem; gap: 0.9rem; }
        .cpl-product-img, .cpl-product-img-placeholder { width: 64px; height: 64px; }
      }
    </style>

    <!-- HERO -->
    <section class="cpl-hero">
      <div class="cpl-hero-inner">
        <div class="cpl-badge">🌿 Curated List</div>
        <h1>Top 25 Clean, Non-Toxic Products<br><span style="color:#16a34a;">(No Microplastics)</span></h1>
        <p class="cpl-hero-sub">I created this list to make clean living simple. Every product here avoids harmful chemicals, unnecessary additives, and microplastics—so you don't have to guess.</p>
      </div>
    </section>

    <!-- PRODUCT LIST -->
    <div class="cpl-body">

      <!-- HOME ESSENTIALS -->
      <div class="cpl-section-header">
        <div class="cpl-section-emoji">🏠</div>
        <div class="cpl-section-label">Section 01</div>
        <div class="cpl-section-title">Home Essentials</div>
      </div>
      <div class="cpl-product-grid">

        <a href="/product/branch-basics-cleaning-essentials-kit" class="cpl-product-card">
          <img src="https://m.media-amazon.com/images/I/51EpYVjZXwL.jpg" alt="Branch Basics Cleaning Kit" class="cpl-product-img">
          <div class="cpl-product-info">
            <div class="cpl-product-name">Branch Basics Cleaning Kit</div>
            <div class="cpl-product-desc">One concentrate, every surface. Plant-based, fragrance-free, human-safe. No harmful chemicals or synthetic fragrances.</div>
            <span class="cpl-product-cta">View on our catalog →</span>
          </div>
        </a>

        <a href="/product/debetool-bamboo-dish-brush-set-6piece" class="cpl-product-card">
          <img src="https://m.media-amazon.com/images/I/81mv9QPzPzL.jpg" alt="Bamboo Dish Brush Set" class="cpl-product-img">
          <div class="cpl-product-info">
            <div class="cpl-product-name">Bamboo Dish Brush Set</div>
            <div class="cpl-product-desc">6-piece set with natural sisal and palm fiber bristles. Zero plastic, compostable, and effective on tough grease.</div>
            <span class="cpl-product-cta">View on our catalog →</span>
          </div>
        </a>

      </div>

      <!-- KITCHEN -->
      <div class="cpl-section-header">
        <div class="cpl-section-emoji">🍳</div>
        <div class="cpl-section-label">Section 02</div>
        <div class="cpl-section-title">Kitchen</div>
      </div>
      <div class="cpl-product-grid">

        <a href="/product/carote-21pcs-white-granite-cookware-set" class="cpl-product-card">
          <img src="https://m.media-amazon.com/images/I/41espsnE9AL._SL500_.jpg" alt="CAROTE Non-Toxic Cookware" class="cpl-product-img">
          <div class="cpl-product-info">
            <div class="cpl-product-name">Carote Non-Toxic Cookware</div>
            <div class="cpl-product-desc">PFOS and PFOA free granite non-stick coating. 21-piece set with pots, pans, and lids — induction compatible.</div>
            <span class="cpl-product-cta">View on our catalog →</span>
          </div>
        </a>

        <a href="/product/reusable-beeswax-wrap-11pack" class="cpl-product-card">
          <img src="https://m.media-amazon.com/images/I/81jwx-bnh4L.jpg" alt="Beeswax Food Wraps" class="cpl-product-img">
          <div class="cpl-product-info">
            <div class="cpl-product-name">Beeswax Food Wraps</div>
            <div class="cpl-product-desc">11-pack reusable food wrap — replaces plastic cling wrap with zero waste. Made from cotton, beeswax, and tree resin.</div>
            <span class="cpl-product-cta">View on our catalog →</span>
          </div>
        </a>

      </div>

      <!-- PERSONAL CARE -->
      <div class="cpl-section-header">
        <div class="cpl-section-emoji">🚿</div>
        <div class="cpl-section-label">Section 03</div>
        <div class="cpl-section-title">Personal Care</div>
      </div>
      <div class="cpl-product-grid">

        <a href="/product/kitsch-shampoo-conditioner-sampler" class="cpl-product-card">
          <img src="https://m.media-amazon.com/images/I/41-rm2R1RbL.jpg" alt="Kitsch Shampoo Bar" class="cpl-product-img">
          <div class="cpl-product-info">
            <div class="cpl-product-name">Kitsch Shampoo Bar</div>
            <div class="cpl-product-desc">Bottle-free shampoo and conditioner bars with rice water, castor oil, and coconut oil. No sulfates, no plastic waste.</div>
            <span class="cpl-product-cta">View on our catalog →</span>
          </div>
        </a>

        <a href="/product/ursa-major-go-easy-shampoo" class="cpl-product-card">
          <img src="https://m.media-amazon.com/images/I/31Zcj4XktXL.jpg" alt="Ursa Major Skincare" class="cpl-product-img">
          <div class="cpl-product-info">
            <div class="cpl-product-name">Ursa Major Skincare</div>
            <div class="cpl-product-desc">Clean, plant-based shampoo with no synthetic fragrance, sulfates, or parabens. Developed with dermatologist input.</div>
            <span class="cpl-product-cta">View on our catalog →</span>
          </div>
        </a>

      </div>

      <!-- WELLNESS -->
      <div class="cpl-section-header">
        <div class="cpl-section-emoji">🧘</div>
        <div class="cpl-section-label">Section 04</div>
        <div class="cpl-section-title">Wellness</div>
      </div>
      <div class="cpl-product-grid">

        <div class="cpl-product-card coming-soon">
          <div class="cpl-product-img-placeholder">🥤</div>
          <div class="cpl-product-info">
            <div class="cpl-product-name">Organic Protein Powder</div>
            <div class="cpl-product-desc">Clean, plant-based protein with no artificial sweeteners, fillers, or synthetic additives. Sourced from whole ingredients.</div>
            <span class="cpl-product-cta-cs">Coming Soon</span>
          </div>
        </div>

      </div>

      <!-- CLOSING CTA -->
      <div class="cpl-closing">
        <div class="cpl-closing-icon">🌿</div>
        <div class="cpl-closing-title">This list keeps getting better</div>
        <p class="cpl-closing-text">I update this list regularly with better, cleaner products. Keep an eye on your inbox.</p>
        <a href="/shop" style="display:inline-flex;align-items:center;gap:0.5rem;font-family:inherit;font-size:0.9rem;font-weight:700;padding:0.8rem 1.75rem;border-radius:12px;background:#16a34a;color:white;text-decoration:none;margin-top:1.5rem;transition:all 0.2s;" onmouseover="this.style.background='#15803d'" onmouseout="this.style.background='#16a34a'">Browse All Clean Products →</a>
      </div>

    </div>
    `,
  });
  res.type('html').send(html);
});

// About page
app.get('/about', (req, res) => {
  const html = layout({
    title: 'About Us',
    description: 'Gen Z Products was created to make healthier living simple. We focus on organic, non-GMO, and non-toxic products that are better for your home, your health, and the environment.',
    activeNav: 'about',
    ogUrl: 'https://genzproducts.org/about',
    content: `
      <div style="max-width:760px;margin:0 auto;padding:4rem 2rem 5rem;">
        <div style="margin-bottom:2rem;">
          <div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:3px;color:#16a34a;margin-bottom:0.75rem;">Who we are</div>
          <h1 style="font-size:clamp(1.8rem,3.5vw,2.75rem);font-weight:800;color:#171717;letter-spacing:-1px;line-height:1.1;margin-bottom:1.25rem;">About Gen Z Products</h1>
        </div>
        <div style="font-size:1.05rem;color:#525252;line-height:1.85;">
          <p style="margin-bottom:1.25rem;">Gen Z Products was created to make healthier living simple.</p>
          <p style="margin-bottom:1.25rem;">We focus on organic, non-GMO, and non-toxic products that are better for your home, your health, and the environment. With so many options available, it can be difficult to know what's actually safe and effective.</p>
          <p style="margin-bottom:1.25rem;">That's why we do the research for you—highlighting products that meet higher standards for quality, safety, and sustainability.</p>
          <p>Our mission is to help you make better everyday choices with confidence.</p>
        </div>
        <div style="margin-top:2.5rem;">
          <a href="/shop" style="display:inline-flex;align-items:center;gap:0.5rem;font-family:inherit;font-size:0.9rem;font-weight:700;padding:0.85rem 2rem;border-radius:12px;background:#16a34a;color:white;text-decoration:none;transition:all 0.2s;" onmouseover="this.style.background='#15803d'" onmouseout="this.style.background='#16a34a'">Shop Our Products →</a>
        </div>
      </div>
    `
  });
  res.type('html').send(html);
});

// Contact page
app.get('/contact', (req, res) => {
  const html = layout({
    title: 'Contact Us',
    description: "Have questions or suggestions? We'd love to hear from you.",
    activeNav: 'contact',
    ogUrl: 'https://genzproducts.org/contact',
    content: `
      <div style="max-width:640px;margin:0 auto;padding:4rem 2rem 5rem;">
        <div style="margin-bottom:2rem;">
          <div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:3px;color:#16a34a;margin-bottom:0.75rem;">Get in touch</div>
          <h1 style="font-size:clamp(1.8rem,3.5vw,2.75rem);font-weight:800;color:#171717;letter-spacing:-1px;line-height:1.1;margin-bottom:1rem;">Contact Us</h1>
          <p style="font-size:1.05rem;color:#525252;line-height:1.7;">Have questions or suggestions? We'd love to hear from you.</p>
        </div>
        <div style="background:#f0fdf4;border:1.5px solid #bbf7d0;border-radius:16px;padding:2rem;">
          <div style="display:flex;align-items:center;gap:0.75rem;margin-bottom:0.5rem;">
            <span style="font-size:1.4rem;">📧</span>
            <div>
              <div style="font-size:0.75rem;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#16a34a;margin-bottom:0.2rem;">Email us</div>
              <a href="mailto:support@genzproducts.org" style="font-size:1rem;font-weight:600;color:#171717;text-decoration:none;border-bottom:2px solid #bbf7d0;transition:border-color 0.2s;" onmouseover="this.style.borderColor='#16a34a'" onmouseout="this.style.borderColor='#bbf7d0'">support@genzproducts.org</a>
            </div>
          </div>
          <p style="font-size:0.85rem;color:#737373;margin-top:0.75rem;">We typically respond within 1–2 business days.</p>
        </div>
      </div>
    `
  });
  res.type('html').send(html);
});

// Privacy Policy page
app.get('/privacy-policy', (req, res) => {
  const html = layout({
    title: 'Privacy Policy',
    description: 'Privacy Policy for Gen Z Products — how we collect, use, and protect your information.',
    activeNav: 'privacy',
    ogUrl: 'https://genzproducts.org/privacy-policy',
    content: `
      <div style="max-width:760px;margin:0 auto;padding:4rem 2rem 5rem;">
        <div style="margin-bottom:2.5rem;">
          <div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:3px;color:#16a34a;margin-bottom:0.75rem;">Legal</div>
          <h1 style="font-size:clamp(1.8rem,3.5vw,2.75rem);font-weight:800;color:#171717;letter-spacing:-1px;line-height:1.1;margin-bottom:0.75rem;">Privacy Policy</h1>
          <p style="font-size:0.9rem;color:#737373;">Last updated: March 2026</p>
        </div>

        <div style="font-size:1.02rem;color:#525252;line-height:1.85;">
          <p style="margin-bottom:1.5rem;">At Gen Z Products (<a href="https://genzproducts.org" style="color:#16a34a;text-decoration:none;border-bottom:1px solid #bbf7d0;">https://genzproducts.org</a>), we respect your privacy and are committed to protecting it.</p>

          <h2 style="font-size:1.2rem;font-weight:700;color:#171717;margin-bottom:0.75rem;margin-top:2rem;">Information We Collect</h2>
          <p style="margin-bottom:1.25rem;">We may collect personal information such as your name and email address when you submit a contact form, sign up for our newsletter, or interact with our website. We also collect browsing data (such as pages visited) through analytics tools to improve our site.</p>

          <h2 style="font-size:1.2rem;font-weight:700;color:#171717;margin-bottom:0.75rem;margin-top:2rem;">How We Use Your Information</h2>
          <ul style="list-style:none;padding:0;margin-bottom:1.25rem;">
            <li style="padding:0.4rem 0;padding-left:1.25rem;position:relative;">
              <span style="position:absolute;left:0;color:#22c55e;font-weight:700;">→</span>
              To respond to inquiries you send us via our contact form or email
            </li>
            <li style="padding:0.4rem 0;padding-left:1.25rem;position:relative;">
              <span style="position:absolute;left:0;color:#22c55e;font-weight:700;">→</span>
              To send newsletter updates and product recommendations — only if you opt in
            </li>
            <li style="padding:0.4rem 0;padding-left:1.25rem;position:relative;">
              <span style="position:absolute;left:0;color:#22c55e;font-weight:700;">→</span>
              To improve our website and user experience
            </li>
            <li style="padding:0.4rem 0;padding-left:1.25rem;position:relative;">
              <span style="position:absolute;left:0;color:#22c55e;font-weight:700;">→</span>
              To analyze traffic and affiliate performance
            </li>
          </ul>

          <h2 style="font-size:1.2rem;font-weight:700;color:#171717;margin-bottom:0.75rem;margin-top:2rem;">Cookies and Affiliate Tracking</h2>
          <p style="margin-bottom:1.25rem;">We use cookies and similar tracking technologies to enhance your experience and to track affiliate referrals. When you click an Amazon affiliate link on our site, Amazon may set cookies to attribute any resulting purchase to us. This tracking is handled by Amazon's systems in accordance with their privacy policy. You can disable cookies in your browser settings, though this may affect site functionality.</p>

          <h2 style="font-size:1.2rem;font-weight:700;color:#171717;margin-bottom:0.75rem;margin-top:2rem;">Affiliate Disclosure</h2>
          <p style="margin-bottom:1.25rem;">Gen Z Products participates in the Amazon Associates Program and other affiliate marketing programs. We earn commissions from qualifying purchases made through affiliate links on this site, at no extra cost to you. Affiliate links are clearly associated with Amazon product listings.</p>

          <h2 style="font-size:1.2rem;font-weight:700;color:#171717;margin-bottom:0.75rem;margin-top:2rem;">Opt-Out &amp; Unsubscribe</h2>
          <p style="margin-bottom:1.25rem;">If you have signed up for our newsletter or email updates, you can unsubscribe at any time by clicking the "Unsubscribe" link at the bottom of any email we send, or by contacting us directly at <a href="mailto:support@genzproducts.org" style="color:#16a34a;text-decoration:none;border-bottom:1px solid #bbf7d0;">support@genzproducts.org</a>. We will remove you from our mailing list promptly.</p>

          <h2 style="font-size:1.2rem;font-weight:700;color:#171717;margin-bottom:0.75rem;margin-top:2rem;">Data Protection</h2>
          <p style="margin-bottom:1.25rem;">We implement standard security measures to protect your information.</p>

          <h2 style="font-size:1.2rem;font-weight:700;color:#171717;margin-bottom:0.75rem;margin-top:2rem;">Your Consent</h2>
          <p style="margin-bottom:1.25rem;">By using our website, you consent to our privacy policy.</p>

          <h2 style="font-size:1.2rem;font-weight:700;color:#171717;margin-bottom:0.75rem;margin-top:2rem;">Contact Us</h2>
          <p>If you have any questions, you can contact us at: <a href="mailto:support@genzproducts.org" style="color:#16a34a;text-decoration:none;border-bottom:1px solid #bbf7d0;">support@genzproducts.org</a></p>
        </div>
      </div>
    `
  });
  res.type('html').send(html);
});

// Stripe checkout success page — fires Meta Pixel Purchase event
// When adding Stripe: set success_url to /checkout/success?session_id={CHECKOUT_SESSION_ID}
// and replace query-param amount with server-side Stripe session lookup for security.
app.get('/checkout/success', async (req, res) => {
  const { session_id, amount, currency = 'USD' } = req.query;
  const value = parseFloat(amount) || 0;

  // If Stripe SDK is available, look up the real session amount
  // (prevents client-side tampering). Add stripe npm package and uncomment:
  // const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  // const session = await stripe.checkout.sessions.retrieve(session_id);
  // const value = session.amount_total / 100;
  // const currency = session.currency.toUpperCase();

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Order Confirmed — Gen Z Products</title>
  <!-- Meta Pixel Code -->
  <script>
  !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
  n.callMethod.apply(n,arguments):n.queue.push(arguments)};
  if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
  n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];
  s.parentNode.insertBefore(t,s)}(window,document,'script',
  'https://connect.facebook.net/en_US/fbevents.js');
  fbq('init','938977822406255');
  fbq('track','PageView');
  fbq('track','Purchase',{value:${value},currency:'${currency.toUpperCase()}'});
  </script>
  <noscript><img height="1" width="1" style="display:none"
  src="https://www.facebook.com/tr?id=938977822406255&ev=Purchase&noscript=1"/></noscript>
  <!-- End Meta Pixel Code -->
  <!-- Google Analytics 4 -->
  ${process.env.GA4_MEASUREMENT_ID ? `<script async src="https://www.googletagmanager.com/gtag/js?id=${process.env.GA4_MEASUREMENT_ID}"></script>` : ''}
  <script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  var _ga4Id = '${process.env.GA4_MEASUREMENT_ID || ''}';
  if (_ga4Id) {
    gtag('js', new Date());
    gtag('config', _ga4Id, { send_page_view: true });
    gtag('event', 'purchase', {
      transaction_id: '${session_id || Date.now()}',
      value: ${value},
      currency: '${currency.toUpperCase()}',
      items: []
    });
  }
  </script>
  <!-- End Google Analytics 4 -->
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    *{margin:0;padding:0;box-sizing:border-box;}
    body{font-family:'Inter',sans-serif;background:#f0fdf4;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:2rem;}
    .card{background:white;border-radius:20px;padding:3rem;max-width:480px;width:100%;text-align:center;box-shadow:0 4px 24px rgba(0,0,0,0.06);}
    .icon{font-size:3rem;margin-bottom:1.25rem;}
    h1{font-size:1.6rem;font-weight:800;color:#111827;margin-bottom:0.75rem;letter-spacing:-0.5px;}
    p{color:#6b7280;font-size:0.95rem;line-height:1.7;margin-bottom:1.5rem;}
    a{display:inline-flex;align-items:center;gap:0.4rem;padding:0.75rem 1.5rem;border-radius:10px;background:#16a34a;color:white;font-weight:700;font-size:0.88rem;text-decoration:none;}
    a:hover{background:#15803d;}
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">✅</div>
    <h1>Order Confirmed!</h1>
    <p>Thank you for your purchase. Your order is being processed and you'll receive a confirmation email shortly.</p>
    <a href="/shop">Continue Shopping →</a>
  </div>
</body>
</html>`;
  res.type('html').send(html);
});

// Send welcome email via Postmark (fire-and-forget, does not block response)
function sendGutResetWelcomeEmail(email) {
  const apiKey = process.env.POSTMARK_API_KEY;
  if (!apiKey) return; // Gracefully skip if not configured

  const htmlBody = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>Your Gut Reset Guide</title>
  <style>
    body{font-family:'Inter',Arial,sans-serif;background:#fff;color:#262626;font-size:16px;line-height:1.8;margin:0;padding:0;}
    .wrap{max-width:580px;margin:0 auto;padding:40px 28px;}
    .logo{font-size:1.1rem;font-weight:800;color:#16a34a;margin-bottom:28px;}
    p{margin:0 0 20px;}
    .cta-btn{display:inline-block;background:#16a34a;color:#fff !important;text-decoration:none;padding:14px 28px;border-radius:10px;font-weight:700;font-size:0.95rem;margin:8px 0 24px;}
    .link{color:#16a34a;font-weight:600;}
    .divider{border:none;border-top:1px solid #f0fdf4;margin:28px 0;}
    .footer{font-size:0.8rem;color:#a3a3a3;margin-top:32px;}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="logo">🌿 Gen Z Products</div>
    <p>Hey,</p>
    <p>If you're here, you're already ahead of most people.</p>
    <p>Your gut controls more than you think—your mood, sleep, and overall health all start there.</p>
    <p>Here's your gut reset guide:</p>
    <a href="https://genzproducts.org/gut-reset-guide" class="cta-btn">👉 Read the Gut Reset Guide</a>
    <p>If you only take one step—start with this:</p>
    <p><strong>Restore beneficial bacteria.</strong></p>
    <p>I break it down here:</p>
    <a href="https://genzproducts.org/blog/the-lost-gut-microbe" class="cta-btn" style="background:#f0fdf4;color:#16a34a !important;border:1.5px solid #bbf7d0;">👉 The Lost Gut Microbe →</a>
    <hr class="divider">
    <p>Talk soon,<br>
    <strong>– Gen Z Products</strong></p>
    <p class="footer">You're receiving this because you signed up at genzproducts.org.<br>
    <a href="https://genzproducts.org" class="link">genzproducts.org</a></p>
  </div>
</body>
</html>`;

  const textBody = `Hey,

If you're here, you're already ahead of most people.

Your gut controls more than you think — your mood, sleep, and overall health all start there.

Here's your gut reset guide:
👉 https://genzproducts.org/gut-reset-guide

If you only take one step — start with this:

Restore beneficial bacteria.

I break it down here:
👉 https://genzproducts.org/blog/the-lost-gut-microbe

Talk soon,
– Gen Z Products

---
You're receiving this because you signed up at genzproducts.org.`;

  const payload = JSON.stringify({
    From: 'Gen Z Products <support@genzproducts.org>',
    To: email,
    Subject: 'Start here 👇 (Gut reset guide inside)',
    HtmlBody: htmlBody,
    TextBody: textBody,
    MessageStream: 'outbound',
  });

  const options = {
    hostname: 'api.postmarkapp.com',
    port: 443,
    path: '/email',
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': apiKey,
      'Content-Length': Buffer.byteLength(payload),
    },
  };

  const req2 = https.request(options, (r) => {
    let body = '';
    r.on('data', (chunk) => { body += chunk; });
    r.on('end', () => {
      if (r.statusCode >= 400) {
        console.error('[Email] Postmark error:', r.statusCode, body);
      } else {
        console.log('[Email] Welcome email sent to', email);
      }
    });
  });
  req2.on('error', (err) => {
    console.error('[Email] Failed to send welcome email:', err.message);
  });
  req2.write(payload);
  req2.end();
}

// Send generic welcome email to all new subscribers (fires for any source)
function sendWelcomeEmail(email) {
  const apiKey = process.env.POSTMARK_API_KEY;
  if (!apiKey) return;

  const htmlBody = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>Welcome to Gen Z Products</title>
  <style>
    body{font-family:'Inter',Arial,sans-serif;background:#fff;color:#262626;font-size:16px;line-height:1.8;margin:0;padding:0;}
    .wrap{max-width:580px;margin:0 auto;padding:40px 28px;}
    .logo{font-size:1.1rem;font-weight:800;color:#16a34a;margin-bottom:28px;}
    p{margin:0 0 20px;}
    h1{font-size:1.8rem;font-weight:800;color:#111;margin:0 0 16px;line-height:1.3;}
    .cta-btn{display:inline-block;background:#16a34a;color:#fff !important;text-decoration:none;padding:14px 28px;border-radius:10px;font-weight:700;font-size:0.95rem;margin:8px 0 24px;}
    .link{color:#16a34a;font-weight:600;}
    .divider{border:none;border-top:1px solid #f0fdf4;margin:28px 0;}
    .footer{font-size:0.8rem;color:#a3a3a3;margin-top:32px;}
    .footer a{color:#a3a3a3;}
    .categories{display:flex;gap:16px;margin:24px 0;}
    .cat-box{flex:1;background:#f0fdf4;border-radius:10px;padding:16px;text-align:center;border:1.5px solid #bbf7d0;}
    .cat-box a{color:#16a34a;font-weight:700;font-size:0.85rem;text-decoration:none;}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="logo">Gen Z Products</div>
    <h1>You're in. Let's find you some clean stuff.</h1>
    <p>Thanks for signing up. Gen Z Products is a curated guide to non-toxic, clean-label products across supplements, personal care, home, and fitness.</p>
    <p>We do the research so you don't have to dig through a thousand Amazon listings to find something that actually works and isn't loaded with junk.</p>
    <p>Here's where to start:</p>
    <div class="categories">
      <div class="cat-box"><a href="https://genzproducts.org/shop/supplements">Supplements</a></div>
      <div class="cat-box"><a href="https://genzproducts.org/shop/personal-care">Personal Care</a></div>
      <div class="cat-box"><a href="https://genzproducts.org/shop/home">Home</a></div>
    </div>
    <a href="https://genzproducts.org/shop" class="cta-btn">Browse the Shop</a>
    <hr class="divider">
    <p>Talk soon,<br><strong>Gen Z Products</strong></p>
    <p class="footer">You're receiving this because you signed up at genzproducts.org.<br>
    <a href="https://genzproducts.org/unsubscribe?email=${encodeURIComponent(email)}">Unsubscribe</a> · <a href="https://genzproducts.org">genzproducts.org</a></p>
  </div>
</body>
</html>`;

  const textBody = `Welcome to Gen Z Products!

Thanks for signing up. We help you find non-toxic, clean-label products across supplements, personal care, home, and fitness.

Start here:
- Supplements: https://genzproducts.org/shop/supplements
- Personal Care: https://genzproducts.org/shop/personal-care
- Home: https://genzproducts.org/shop/home
- Full Shop: https://genzproducts.org/shop

Talk soon,
Gen Z Products

---
You're receiving this because you signed up at genzproducts.org.
Unsubscribe: https://genzproducts.org/unsubscribe?email=${encodeURIComponent(email)}`;

  const payload = JSON.stringify({
    From: 'Gen Z Products <support@genzproducts.org>',
    To: email,
    Subject: "You're on the list",
    HtmlBody: htmlBody,
    TextBody: textBody,
    MessageStream: 'outbound',
  });

  const options = {
    hostname: 'api.postmarkapp.com',
    port: 443,
    path: '/email',
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': apiKey,
      'Content-Length': Buffer.byteLength(payload),
    },
  };

  const req = https.request(options, (r) => {
    let body = '';
    r.on('data', (chunk) => { body += chunk; });
    r.on('end', () => {
      if (r.statusCode >= 400) {
        console.error('[Email] Welcome email error:', r.statusCode, body);
      } else {
        console.log('[Email] Welcome email sent to', email);
      }
    });
  });
  req.on('error', (err) => {
    console.error('[Email] Failed to send welcome email:', err.message);
  });
  req.write(payload);
  req.end();
}

// Send newsletter blast to a single subscriber
function sendNewsletterEmail(email, subject, bodyHtml) {
  const apiKey = process.env.POSTMARK_API_KEY;
  if (!apiKey) return;

  const htmlBody = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body{font-family:'Inter',Arial,sans-serif;background:#fff;color:#262626;font-size:16px;line-height:1.8;margin:0;padding:0;}
    .wrap{max-width:600px;margin:0 auto;padding:40px 28px;}
    .logo{font-size:1.1rem;font-weight:800;color:#16a34a;margin-bottom:28px;}
    .content{font-size:1rem;line-height:1.8;}
    .footer{font-size:0.8rem;color:#a3a3a3;margin-top:32px;border-top:1px solid #f0fdf4;padding-top:20px;}
    .footer a{color:#a3a3a3;}
    .divider{border:none;border-top:1px solid #f0fdf4;margin:28px 0;}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="logo">Gen Z Products</div>
    <div class="content">${bodyHtml}</div>
    <hr class="divider">
    <p class="footer">You're receiving this because you signed up at genzproducts.org.<br>
    <a href="https://genzproducts.org/unsubscribe?email=${encodeURIComponent(email)}">Unsubscribe</a> · <a href="https://genzproducts.org">genzproducts.org</a></p>
  </div>
</body>
</html>`;

  const textBody = `${bodyHtml.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')}

---
Unsubscribe: https://genzproducts.org/unsubscribe?email=${encodeURIComponent(email)}`;

  const payload = JSON.stringify({
    From: 'Gen Z Products <support@genzproducts.org>',
    To: email,
    Subject: subject,
    HtmlBody: htmlBody,
    TextBody: textBody,
    MessageStream: 'outbound',
  });

  const options = {
    hostname: 'api.postmarkapp.com',
    port: 443,
    path: '/email',
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': apiKey,
      'Content-Length': Buffer.byteLength(payload),
    },
  };

  const req = https.request(options, (r) => {
    let body = '';
    r.on('data', (chunk) => { body += chunk; });
    r.on('end', () => {
      if (r.statusCode >= 400) {
        console.error('[Email] Newsletter error for', email + ':', r.statusCode, body);
      }
    });
  });
  req.on('error', (err) => {
    console.error('[Email] Newsletter send error:', err.message);
  });
  req.write(payload);
  req.end();
}

// Send blog notification email to a single subscriber
function sendBlogNotificationEmail(email, postTitle, excerpt, postUrl) {
  const apiKey = process.env.POSTMARK_API_KEY;
  if (!apiKey) return;

  const htmlBody = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>${postTitle}</title>
  <style>
    body{font-family:'Inter',Arial,sans-serif;background:#fff;color:#262626;font-size:16px;line-height:1.8;margin:0;padding:0;}
    .wrap{max-width:580px;margin:0 auto;padding:40px 28px;}
    .logo{font-size:1.1rem;font-weight:800;color:#16a34a;margin-bottom:28px;}
    .eyebrow{font-size:0.8rem;text-transform:uppercase;letter-spacing:1.5px;color:#16a34a;font-weight:700;margin-bottom:12px;}
    h1{font-size:1.8rem;font-weight:800;color:#111;margin:0 0 16px;line-height:1.3;}
    p{margin:0 0 20px;}
    .excerpt{font-size:1.05rem;color:#444;border-left:3px solid #bbf7d0;padding-left:16px;margin:20px 0;}
    .cta-btn{display:inline-block;background:#16a34a;color:#fff !important;text-decoration:none;padding:14px 28px;border-radius:10px;font-weight:700;font-size:0.95rem;margin:8px 0 24px;}
    .link{color:#16a34a;font-weight:600;}
    .divider{border:none;border-top:1px solid #f0fdf4;margin:28px 0;}
    .footer{font-size:0.8rem;color:#a3a3a3;margin-top:32px;}
    .footer a{color:#a3a3a3;}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="logo">Gen Z Products</div>
    <div class="eyebrow">New Article</div>
    <h1>${postTitle}</h1>
    <div class="excerpt">${excerpt}</div>
    <a href="${postUrl}" class="cta-btn">Read the Full Article</a>
    <hr class="divider">
    <p class="footer">You're receiving this because you signed up at genzproducts.org.<br>
    <a href="https://genzproducts.org/unsubscribe?email=${encodeURIComponent(email)}">Unsubscribe</a> · <a href="https://genzproducts.org">genzproducts.org</a></p>
  </div>
</body>
</html>`;

  const textBody = `${postTitle}

${excerpt}

Read the full article:
${postUrl}

---
Unsubscribe: https://genzproducts.org/unsubscribe?email=${encodeURIComponent(email)}`;

  const payload = JSON.stringify({
    From: 'Gen Z Products <support@genzproducts.org>',
    To: email,
    Subject: `New post: ${postTitle}`,
    HtmlBody: htmlBody,
    TextBody: textBody,
    MessageStream: 'outbound',
  });

  const options = {
    hostname: 'api.postmarkapp.com',
    port: 443,
    path: '/email',
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': apiKey,
      'Content-Length': Buffer.byteLength(payload),
    },
  };

  const req = https.request(options, (r) => {
    let body = '';
    r.on('data', (chunk) => { body += chunk; });
    r.on('end', () => {
      if (r.statusCode >= 400) {
        console.error('[Email] Blog notification error for', email + ':', r.statusCode, body);
      }
    });
  });
  req.on('error', (err) => {
    console.error('[Email] Blog notification send error:', err.message);
  });
  req.write(payload);
  req.end();
}

// API: Unsubscribe (one-click)
app.post('/api/unsubscribe', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ success: false, message: 'Email required.' });

  const cleanEmail = email.trim().toLowerCase();
  try {
    await pool.query(
      `UPDATE subscribers SET unsubscribed_at = NOW() WHERE LOWER(email) = $1 AND unsubscribed_at IS NULL`,
      [cleanEmail]
    );
    res.json({ success: true, message: "You've been unsubscribed." });
  } catch (err) {
    console.error('Unsubscribe error:', err.message);
    res.status(500).json({ success: false, message: 'Something went wrong.' });
  }
});

// GET: Unsubscribe confirmation page
app.get('/unsubscribe', (req, res) => {
  const { email } = req.query;
  if (!email) return res.redirect('/');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>Unsubscribed</title>
  <style>
    body{font-family:'Inter',Arial,sans-serif;background:#f0fdf4;color:#262626;font-size:16px;line-height:1.8;margin:0;padding:0;display:flex;align-items:center;justify-content:center;min-height:100vh;}
    .card{max-width:480px;width:100%;margin:1rem;background:#fff;border-radius:16px;padding:48px 40px;text-align:center;box-shadow:0 4px 24px rgba(0,0,0,0.08);}
    .logo{font-size:1.1rem;font-weight:800;color:#16a34a;margin-bottom:24px;}
    h1{font-size:1.6rem;font-weight:800;color:#111;margin:0 0 16px;}
    p{margin:0 0 24px;color:#666;}
    .btn{display:inline-block;background:#16a34a;color:#fff !important;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700;}
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">Gen Z Products</div>
    <h1>You're unsubscribed</h1>
    <p>You've been removed from our mailing list. We're sorry to see you go. If you change your mind, you can always sign up again at genzproducts.org.</p>
    <a href="https://genzproducts.org" class="btn">Back to Gen Z Products</a>
  </div>
</body>
</html>`;
  res.send(html);
});

// API: Newsletter Blast - Send
app.post('/api/admin/newsletter/send', async (req, res) => {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey || req.query.key !== adminKey) {
    return res.status(401).json({ success: false, message: 'Unauthorized.' });
  }

  const { subject, body } = req.body;
  if (!subject || !body) {
    return res.status(400).json({ success: false, message: 'Subject and body are required.' });
  }

  try {
    const countResult = await pool.query('SELECT COUNT(*) FROM subscribers WHERE unsubscribed_at IS NULL');
    const totalCount = parseInt(countResult.rows[0].count);

    if (totalCount === 0) {
      return res.json({ success: false, message: 'No active subscribers to send to.' });
    }

    const subscribers = await pool.query(
      'SELECT email FROM subscribers WHERE unsubscribed_at IS NULL ORDER BY subscribed_at ASC'
    );

    let sent = 0;
    let errors = 0;

    // Rate-limit: send 10 emails, then wait 100ms, batch by batch
    const BATCH_SIZE = 10;
    const BATCH_DELAY = 100;

    async function sendBatch(batch) {
      await Promise.all(batch.map(sub => {
        return new Promise((resolve) => {
          sendNewsletterEmail(sub.email, subject, body);
          sent++;
          resolve();
        });
      }));
    }

    for (let i = 0; i < subscribers.rows.length; i += BATCH_SIZE) {
      const batch = subscribers.rows.slice(i, i + BATCH_SIZE);
      await sendBatch(batch);
      if (i + BATCH_SIZE < subscribers.rows.length) {
        await new Promise(r => setTimeout(r, BATCH_DELAY));
      }
    }

    console.log(`[Newsletter] Blast sent to ${sent} subscribers. Errors: ${errors}`);
    res.json({ success: true, sent, total: totalCount });
  } catch (err) {
    console.error('Newsletter send error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET: Admin Newsletter Blast page
app.get('/admin/newsletter', async (req, res) => {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey || req.query.key !== adminKey) {
    return res.status(401).set('Content-Type', 'text/html').send(`<!DOCTYPE html>
<html><head><title>Unauthorized</title>
<style>body{background:#0f0f0f;color:#666;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;}
.box{text-align:center;}.box h1{color:#ff4444;font-size:2rem;}p{margin-top:.5rem;}</style></head>
<body><div class="box"><h1>401</h1><p>Access denied. Provide ?key=ADMIN_KEY</p></div></body></html>`);
    return;
  }

  try {
    const countResult = await pool.query('SELECT COUNT(*) FROM subscribers WHERE unsubscribed_at IS NULL');
    const activeSubscribers = parseInt(countResult.rows[0].count);

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Newsletter Blast</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root { --bg: #0f0f0f; --surface: #1a1a1a; --surface2: #222; --border: #2a2a2a; --text: #e0e0e0; --muted: #888; --accent: #16a34a; }
    body { background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; min-height: 100vh; }
    a { color: var(--accent); text-decoration: none; }
    .container { max-width: 720px; margin: 0 auto; padding: 2rem 1rem 3rem; }
    .header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 2rem; padding-bottom: 1rem; border-bottom: 1px solid var(--border); }
    .header h1 { font-size: 1.5rem; font-weight: 700; }
    .header h1 span { color: var(--accent); }
    .back { font-size: .85rem; color: var(--muted); }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 2rem; margin-bottom: 1.5rem; }
    .stat { background: #0f2e1a; border: 1px solid #1a4a2a; border-radius: 8px; padding: 1.5rem 2rem; text-align: center; margin-bottom: 2rem; }
    .stat .number { font-size: 3rem; font-weight: 800; color: #4ade80; line-height: 1; }
    .stat .label { font-size: .85rem; color: var(--muted); margin-top: .5rem; }
    .form-group { margin-bottom: 1.5rem; }
    label { display: block; font-size: .85rem; font-weight: 600; color: var(--text); margin-bottom: .5rem; }
    input, textarea { width: 100%; background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; color: var(--text); font-family: inherit; font-size: .95rem; padding: .75rem 1rem; outline: none; }
    input:focus, textarea:focus { border-color: var(--accent); }
    textarea { min-height: 200px; resize: vertical; line-height: 1.6; }
    .preview-wrap { background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; padding: 1.5rem; margin-top: 1rem; max-height: 300px; overflow-y: auto; white-space: pre-wrap; font-size: .85rem; color: var(--muted); display: none; }
    .btn { display: inline-flex; align-items: center; gap: .5rem; background: var(--accent); color: #fff; border: none; border-radius: 8px; padding: .75rem 1.5rem; font-size: .95rem; font-weight: 700; cursor: pointer; font-family: inherit; }
    .btn:hover { background: #15803d; }
    .btn:disabled { opacity: .5; cursor: not-allowed; }
    .btn-secondary { background: var(--surface2); border: 1px solid var(--border); color: var(--text); cursor: pointer; }
    .btn-secondary:hover { background: var(--border); }
    .msg { padding: 1rem 1.25rem; border-radius: 8px; margin-bottom: 1.5rem; font-size: .9rem; }
    .msg-success { background: #0f2e1a; border: 1px solid #1a4a2a; color: #4ade80; }
    .msg-error { background: #2e0f0f; border: 1px solid #4a1a1a; color: #f87171; }
    .warn { background: #2e1a00; border: 1px solid #4a2a00; border-radius: 8px; padding: 1rem 1.25rem; font-size: .85rem; color: #fbbf24; margin-bottom: 1.5rem; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1><span>Email</span> Newsletter Blast</h1>
      <a href="/admin/analytics?key=${adminKey}" class="back">Analytics</a>
    </div>

    <div class="stat">
      <div class="number" id="subCount">${activeSubscribers}</div>
      <div class="label">Active Subscribers</div>
    </div>

    <div class="warn">Every email will include an unsubscribe link at the bottom. Unsubscribed users are automatically excluded.</div>

    <div id="msgBox" style="display:none" class="msg"></div>

    <div class="card">
      <div class="form-group">
        <label for="subject">Subject Line</label>
        <input type="text" id="subject" placeholder="e.g., Our top clean picks this week" />
      </div>
      <div class="form-group">
        <label for="body">Body (HTML supported)</label>
        <textarea id="body" placeholder="<p>Your message here...</p>
<p>You can use <strong>bold</strong>, <em>italic</em>, and <a href=&quot;https://...&quot;>links</a>.</p>"></textarea>
      </div>
      <div class="form-group">
        <button class="btn-secondary" onclick="togglePreview()">Preview Body</button>
        <div id="previewBox" class="preview-wrap"></div>
      </div>
      <button class="btn" id="sendBtn" onclick="sendBlast()">
        <span id="sendBtnText">Send to All Subscribers</span>
      </button>
    </div>
  </div>

  <script>
    function togglePreview() {
      const box = document.getElementById('previewBox');
      if (box.style.display === 'none') {
        const body = document.getElementById('body').value.replace(/</g, '&lt;').replace(/>/g, '&gt;');
        box.style.display = 'block';
        box.innerHTML = body || '(empty)';
      } else {
        box.style.display = 'none';
      }
    }

    async function sendBlast() {
      const subject = document.getElementById('subject').value.trim();
      const body = document.getElementById('body').value.trim();

      if (!subject || !body) {
        showMsg('Please fill in both subject and body.', 'error');
        return;
      }

      const btn = document.getElementById('sendBtn');
      const btnText = document.getElementById('sendBtnText');
      btn.disabled = true;
      btnText.textContent = 'Sending...';

      try {
        const res = await fetch('/api/admin/newsletter/send?key=${adminKey}', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subject, body })
        });
        const data = await res.json();
        if (data.success) {
          showMsg('Blast sent successfully! ' + data.sent + ' emails delivered to ' + data.total + ' subscribers.', 'success');
          btnText.textContent = 'Sent!';
        } else {
          showMsg(data.message || 'Failed to send.', 'error');
          btn.disabled = false;
          btnText.textContent = 'Send to All Subscribers';
        }
      } catch (e) {
        showMsg('Network error. Please try again.', 'error');
        btn.disabled = false;
        btnText.textContent = 'Send to All Subscribers';
      }
    }

    function showMsg(text, type) {
      const box = document.getElementById('msgBox');
      box.style.display = 'block';
      box.className = 'msg msg-' + type;
      box.textContent = text;
    }
  </script>
</body>
</html>`;

    res.send(html);
  } catch (err) {
    console.error('Admin newsletter page error:', err.message);
    res.status(500).send('<pre style="color:#ff4444;padding:2rem;">Error: ' + err.message + '</pre>');
  }
});

// GET: Admin Blog Publish page
app.get('/admin/blog/new', async (req, res) => {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey || req.query.key !== adminKey) {
    return res.status(401).set('Content-Type', 'text/html').send(`<!DOCTYPE html>
<html><head><title>Unauthorized</title>
<style>body{background:#0f0f0f;color:#666;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;}
.box{text-align:center;}.box h1{color:#ff4444;font-size:2rem;}p{margin-top:.5rem;}</style></head>
<body><div class="box"><h1>401</h1><p>Access denied. Provide ?key=ADMIN_KEY</p></div></body></html>`);
    return;
  }

  try {
    const countResult = await pool.query('SELECT COUNT(*) FROM subscribers WHERE unsubscribed_at IS NULL');
    const activeSubscribers = parseInt(countResult.rows[0].count);

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Publish Blog Post</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root { --bg: #0f0f0f; --surface: #1a1a1a; --surface2: #222; --border: #2a2a2a; --text: #e0e0e0; --muted: #888; --accent: #16a34a; }
    body { background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; min-height: 100vh; }
    a { color: var(--accent); text-decoration: none; }
    .container { max-width: 720px; margin: 0 auto; padding: 2rem 1rem 3rem; }
    .header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 2rem; padding-bottom: 1rem; border-bottom: 1px solid var(--border); }
    .header h1 { font-size: 1.5rem; font-weight: 700; }
    .header h1 span { color: var(--accent); }
    .back { font-size: .85rem; color: var(--muted); }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 2rem; margin-bottom: 1.5rem; }
    .stat { background: #0f2e1a; border: 1px solid #1a4a2a; border-radius: 8px; padding: 1.5rem 2rem; text-align: center; margin-bottom: 2rem; }
    .stat .number { font-size: 3rem; font-weight: 800; color: #4ade80; line-height: 1; }
    .stat .label { font-size: .85rem; color: var(--muted); margin-top: .5rem; }
    .form-group { margin-bottom: 1.5rem; }
    label { display: block; font-size: .85rem; font-weight: 600; color: var(--text); margin-bottom: .5rem; }
    input, textarea, select { width: 100%; background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; color: var(--text); font-family: inherit; font-size: .95rem; padding: .75rem 1rem; outline: none; }
    input:focus, textarea:focus, select:focus { border-color: var(--accent); }
    textarea { min-height: 120px; resize: vertical; }
    textarea.big { min-height: 300px; }
    .row { display: flex; gap: 1rem; }
    .row .form-group { flex: 1; }
    .btn { display: inline-flex; align-items: center; gap: .5rem; background: var(--accent); color: #fff; border: none; border-radius: 8px; padding: .75rem 1.5rem; font-size: .95rem; font-weight: 700; cursor: pointer; font-family: inherit; }
    .btn:hover { background: #15803d; }
    .btn:disabled { opacity: .5; cursor: not-allowed; }
    .btn-secondary { background: var(--surface2); border: 1px solid var(--border); color: var(--text); cursor: pointer; }
    .msg { padding: 1rem 1.25rem; border-radius: 8px; margin-bottom: 1.5rem; font-size: .9rem; }
    .msg-success { background: #0f2e1a; border: 1px solid #1a4a2a; color: #4ade80; }
    .msg-error { background: #2e0f0f; border: 1px solid #4a1a1a; color: #f87171; }
    .warn { background: #2e1a00; border: 1px solid #4a2a00; border-radius: 8px; padding: 1rem 1.25rem; font-size: .85rem; color: #fbbf24; margin-bottom: 1.5rem; }
    .slug-preview { font-size: .8rem; color: var(--muted); margin-top: .25rem; }
    .check-wrap { display: flex; align-items: center; gap: .5rem; margin-bottom: 1.5rem; }
    .check-wrap input[type="checkbox"] { width: auto; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1><span>Blog</span> Publish Post</h1>
      <a href="/admin/analytics?key=${adminKey}" class="back">Analytics</a>
    </div>

    <div class="stat">
      <div class="number">${activeSubscribers}</div>
      <div class="label">Subscribers will be notified when you publish</div>
    </div>

    <div class="warn">Publishing will immediately email all active subscribers with the post title, excerpt, and link. Check your content before submitting.</div>

    <div id="msgBox" style="display:none" class="msg"></div>

    <div class="card">
      <div class="form-group">
        <label for="title">Post Title</label>
        <input type="text" id="title" placeholder="e.g., The Truth About Aluminum in Deodorant" />
      </div>
      <div class="row">
        <div class="form-group">
          <label for="slug">URL Slug</label>
          <input type="text" id="slug" placeholder="truth-about-aluminum-deodorant" oninput="updateSlugPreview()" />
          <div class="slug-preview" id="slugPreview">genzproducts.org/blog/</div>
        </div>
        <div class="form-group">
          <label for="category">Category</label>
          <select id="category">
            <option value="Clean Living">Clean Living</option>
            <option value="Shopping Guide">Shopping Guide</option>
            <option value="Ingredient Deep Dive">Ingredient Deep Dive</option>
            <option value="Product Reviews">Product Reviews</option>
          </select>
        </div>
      </div>
      <div class="row">
        <div class="form-group">
          <label for="excerpt">Excerpt (shown in email)</label>
          <textarea id="excerpt" placeholder="A short preview of the article (1-2 sentences)..."></textarea>
        </div>
      </div>
      <div class="form-group">
        <label for="readTime">Read Time</label>
        <input type="text" id="readTime" placeholder="e.g., 7 min read" value="5 min read" />
      </div>
      <div class="form-group">
        <label for="content">Full Article HTML</label>
        <textarea id="content" class="big" placeholder="<p>Your article content here. Use &lt;p&gt;, &lt;h2&gt;, &lt;ul&gt;, etc.</p>"></textarea>
      </div>
      <div class="check-wrap">
        <input type="checkbox" id="notifySubscribers" checked />
        <label for="notifySubscribers" style="margin-bottom:0;font-weight:400;font-size:.9rem;">Email all subscribers when this post goes live</label>
      </div>
      <button class="btn" id="publishBtn" onclick="publishPost()">
        <span id="publishBtnText">Publish &amp; Notify Subscribers</span>
      </button>
    </div>
  </div>

  <script>
    function updateSlugPreview() {
      const val = document.getElementById('slug').value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
      document.getElementById('slugPreview').textContent = 'genzproducts.org/blog/' + (val || '...');
      if (!document.getElementById('slug').dataset.manual) {
        document.getElementById('slug').dataset.manual = 'true';
      }
    }

    document.getElementById('title').addEventListener('input', function() {
      if (!document.getElementById('slug').dataset.manual) return;
      // Auto-generate slug from title
    });

    document.getElementById('title').addEventListener('input', function() {
      if (document.getElementById('slug').dataset.manual === 'true') return;
      const slug = this.value.trim().toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').substring(0, 80);
      document.getElementById('slug').value = slug;
      updateSlugPreview();
    });

    document.getElementById('slug').addEventListener('focus', function() {
      this.dataset.manual = 'true';
    });

    async function publishPost() {
      const title = document.getElementById('title').value.trim();
      const slug = document.getElementById('slug').value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
      const category = document.getElementById('category').value;
      const excerpt = document.getElementById('excerpt').value.trim();
      const readTime = document.getElementById('readTime').value.trim() || '5 min read';
      const content = document.getElementById('content').value.trim();
      const notify = document.getElementById('notifySubscribers').checked;

      if (!title || !slug || !excerpt || !content) {
        showMsg('Please fill in title, excerpt, and content.', 'error');
        return;
      }

      const btn = document.getElementById('publishBtn');
      btn.disabled = true;
      document.getElementById('publishBtnText').textContent = 'Publishing...';

      try {
        const res = await fetch('/api/admin/blog/publish?key=${adminKey}', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, slug, category, excerpt, readTime, content, notify })
        });
        const data = await res.json();
        if (data.success) {
          showMsg('Post published! ' + (notify ? (data.emailsSent || 0) + ' subscriber emails sent.' : 'No emails sent (notify was unchecked).'), 'success');
          btn.textContent = 'Published!';
          setTimeout(() => window.location.reload(), 2000);
        } else {
          showMsg(data.message || 'Failed to publish.', 'error');
          btn.disabled = false;
          document.getElementById('publishBtnText').textContent = 'Publish & Notify Subscribers';
        }
      } catch (e) {
        showMsg('Network error. Please try again.', 'error');
        btn.disabled = false;
        document.getElementById('publishBtnText').textContent = 'Publish & Notify Subscribers';
      }
    }

    function showMsg(text, type) {
      const box = document.getElementById('msgBox');
      box.style.display = 'block';
      box.className = 'msg msg-' + type;
      box.textContent = text;
    }
  </script>
</body>
</html>`;

    res.send(html);
  } catch (err) {
    console.error('Admin blog new page error:', err.message);
    res.status(500).send('<pre style="color:#ff4444;padding:2rem;">Error: ' + err.message + '</pre>');
  }
});

// POST: Publish a new blog post (admin only)
app.post('/api/admin/blog/publish', async (req, res) => {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey || req.query.key !== adminKey) {
    return res.status(401).json({ success: false, message: 'Unauthorized.' });
  }

  const { title, slug, category, excerpt, readTime, content, notify } = req.body;

  if (!title || !slug || !excerpt || !content) {
    return res.status(400).json({ success: false, message: 'title, slug, excerpt, and content are required.' });
  }

  // Sanitize slug
  const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');

  try {
    // Insert into blog_posts table
    const postResult = await pool.query(
      `INSERT INTO blog_posts (slug, title, excerpt, content, category, read_time, publish_date, published)
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), true)
       ON CONFLICT (slug) DO UPDATE SET
         title = EXCLUDED.title,
         excerpt = EXCLUDED.excerpt,
         content = EXCLUDED.content,
         category = EXCLUDED.category,
         read_time = EXCLUDED.read_time,
         publish_date = NOW(),
         published = true
       RETURNING id`,
      [cleanSlug, title.trim(), excerpt.trim(), content, category || 'Clean Living', readTime || '5 min read']
    );

    const postUrl = `https://genzproducts.org/blog/${cleanSlug}`;
    let emailsSent = 0;

    // Notify all active subscribers if requested
    if (notify !== false) {
      const subscribers = await pool.query(
        'SELECT email FROM subscribers WHERE unsubscribed_at IS NULL ORDER BY subscribed_at ASC'
      );

      const BATCH_SIZE = 10;
      const BATCH_DELAY = 100;

      for (let i = 0; i < subscribers.rows.length; i += BATCH_SIZE) {
        const batch = subscribers.rows.slice(i, i + BATCH_SIZE);
        await Promise.all(batch.map(sub => {
          sendBlogNotificationEmail(sub.email, title.trim(), excerpt.trim(), postUrl);
          return Promise.resolve();
        }));
        emailsSent += batch.length;
        if (i + BATCH_SIZE < subscribers.rows.length) {
          await new Promise(r => setTimeout(r, BATCH_DELAY));
        }
      }
    }

    console.log(`[Blog] Published "${title}" - ${emailsSent} subscriber emails sent.`);
    res.json({ success: true, slug: cleanSlug, emailsSent });
  } catch (err) {
    console.error('Blog publish error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET: Serve blog posts from the database dynamically
async function getDbBlogPosts(publishedOnly = true) {
  try {
    const where = publishedOnly ? 'WHERE published = true' : '';
    const result = await pool.query(
      `SELECT slug, title, meta_title, meta_description, excerpt, content, hero_emoji, category, read_time, publish_date
       FROM blog_posts ${where} ORDER BY publish_date DESC`
    );
    return result.rows.map(row => ({
      ...row,
      content: row.content || '',
      heroEmoji: row.hero_emoji || '',
      publishDate: row.publish_date ? new Date(row.publish_date).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : '',
      metaTitle: row.meta_title || row.title,
      metaDescription: row.meta_description || row.excerpt,
    }));
  } catch (err) {
    console.warn('[Blog] Could not fetch DB blog posts:', err.message);
    return [];
  }
}
app.post('/api/subscribe', async (req, res) => {
  try {
    const { email, first_name, source } = req.body;
    console.log('[subscribe] attempt:', { email: email ? email.substring(0, 3) + '***' : null, source });

    if (!email || !email.includes('@') || !email.includes('.')) {
      return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = first_name ? first_name.trim().substring(0, 100) : null;
    const allowedSources = ['website', 'homepage', 'blog', 'blog_post', 'gut_reset_guide', 'popup', 'sticky_bar', 'footer', 'newsletter_section', 'exit_popup', 'hero_form', 'mid_article', 'end_article', 'homepage_hero', 'homepage_footer', 'product_page_inline'];
    const cleanSource = allowedSources.includes(source) ? source : 'website';

    const result = await pool.query(
      `INSERT INTO subscribers (email, first_name, source)
       VALUES ($1, $2, $3)
       ON CONFLICT (LOWER(email)) DO UPDATE SET
         first_name = COALESCE(EXCLUDED.first_name, subscribers.first_name),
         metadata = subscribers.metadata
       RETURNING id, (xmax = 0) AS is_new`,
      [cleanEmail, cleanName, cleanSource]
    );

    const isNew = result.rows[0]?.is_new;

    // Track email signup for analytics (fire and forget)
    if (isNew) {
      const referrer = req.headers.referer || req.headers.referrer || '';
      const ip = req.ip || req.connection?.remoteAddress || '';
      trackEmailSignup(cleanEmail, cleanSource, referrer, ip);
    }

    // Send welcome email for all new subscribers (fire-and-forget)
    if (isNew) {
      sendWelcomeEmail(cleanEmail);
    }

    res.json({
      success: true,
      message: isNew
        ? (cleanSource === 'gut_reset_guide' ? 'Guide sent! Check your inbox.' : 'Welcome to the family! Check your inbox soon.')
        : 'You\'re already on the list!',
      is_new: isNew
    });
  } catch (err) {
    console.error('Subscribe error:', err.message);
    res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

// API: Subscriber count (public, for social proof)
app.get('/api/subscribers/count', async (req, res) => {
  try {
    const result = await pool.query('SELECT COUNT(*) FROM subscribers WHERE unsubscribed_at IS NULL');
    res.json({ success: true, count: parseInt(result.rows[0].count) });
  } catch (err) {
    res.json({ success: true, count: 0 });
  }
});

// API: Product data (for future use)
app.get('/api/products', (req, res) => {
  const { category } = req.query;
  const filtered = category ? getProductsByCategory(category) : products;
  res.json({
    success: true,
    count: filtered.length,
    products: filtered.map(p => ({
      id: p.id,
      name: p.name,
      brand: p.brand,
      price: p.price,
      rating: p.rating,
      reviews: p.reviews,
      category: p.category,
      badges: p.badges,
      image: p.image,
      affiliateUrl: p.affiliateUrl,
    })),
  });
});

app.get('/api/categories', (req, res) => {
  res.json({ success: true, categories });
});

// robots.txt — allow all crawlers, block /api/, reference sitemap
app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(
    'User-agent: *\n' +
    'Allow: /\n' +
    'Disallow: /api/\n' +
    '\n' +
    'Sitemap: https://genzproducts.org/sitemap.xml\n'
  );
});

// sitemap.xml — dynamically built from products, categories, blog posts
app.get('/sitemap.xml', (req, res) => {
  const BASE_URL = 'https://genzproducts.org';
  const today = new Date().toISOString().split('T')[0];

  const staticPages = [
    { url: '/',               priority: '1.0', changefreq: 'daily'   },
    { url: '/shop',           priority: '0.9', changefreq: 'daily'   },
    { url: '/categories',     priority: '0.9', changefreq: 'weekly'  },
    { url: '/blog',           priority: '0.8', changefreq: 'weekly'  },
    { url: '/gut-reset-guide', priority: '0.8', changefreq: 'monthly'  },
    { url: '/about',          priority: '0.4', changefreq: 'monthly' },
    { url: '/contact',        priority: '0.3', changefreq: 'monthly' },
    { url: '/privacy-policy', priority: '0.2', changefreq: 'yearly'  },
  ];

  const categoryUrls = categories.map(cat => ({
    url: `/shop/${cat.id}`,
    priority: '0.8',
    changefreq: 'weekly',
  }));

  const productUrls = products.map(p => ({
    url: `/product/${p.id}`,
    priority: '0.7',
    changefreq: 'monthly',
  }));

  const blogPosts = getAllBlogPosts();
  const blogUrls = blogPosts.map(post => ({
    url: `/blog/${post.slug}`,
    priority: '0.6',
    changefreq: 'monthly',
  }));

  const allUrls = [...staticPages, ...categoryUrls, ...productUrls, ...blogUrls];

  const urlEntries = allUrls.map(({ url, priority, changefreq }) =>
    `  <url>\n    <loc>${BASE_URL}${url}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>${changefreq}</changefreq>\n    <priority>${priority}</priority>\n  </url>`
  ).join('\n');

  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urlEntries + '\n' +
    '</urlset>';

  res.type('application/xml').send(xml);
});

// ============================================
// Admin Analytics Dashboard
// ============================================
app.get('/admin/analytics', async (req, res) => {
  // Auth check
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey || req.query.key !== adminKey) {
    res.status(401).set('Content-Type', 'text/html').send(`<!DOCTYPE html>
<html><head><title>Unauthorized</title>
<style>body{background:#0f0f0f;color:#666;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;}
.box{text-align:center;}.box h1{color:#ff4444;font-size:2rem;}p{margin-top:.5rem;}</style></head>
<body><div class="box"><h1>401</h1><p>Access denied. Provide ?key=ADMIN_KEY</p></div></body></html>`);
    return;
  }

  try {
    // Run all queries in parallel for both periods
    const [
      stats7, stats30,
      daily7, daily30,
      pages7, pages30,
      referrers7,
      signups7, signups30
    ] = await Promise.all([
      // Total stats 7d
      pool.query(`SELECT
        (SELECT COUNT(*) FROM page_views WHERE created_at >= NOW() - INTERVAL '7 days') as pv,
        (SELECT COUNT(DISTINCT ip_hash) FROM page_views WHERE created_at >= NOW() - INTERVAL '7 days') as uv,
        (SELECT COUNT(*) FROM email_signups WHERE created_at >= NOW() - INTERVAL '7 days') as es`),
      // Total stats 30d
      pool.query(`SELECT
        (SELECT COUNT(*) FROM page_views WHERE created_at >= NOW() - INTERVAL '30 days') as pv,
        (SELECT COUNT(DISTINCT ip_hash) FROM page_views WHERE created_at >= NOW() - INTERVAL '30 days') as uv,
        (SELECT COUNT(*) FROM email_signups WHERE created_at >= NOW() - INTERVAL '30 days') as es`),
      // Daily visitors 7d
      pool.query(`SELECT DATE(created_at) as date, COUNT(DISTINCT ip_hash) as visitors
        FROM page_views WHERE created_at >= NOW() - INTERVAL '7 days'
        GROUP BY DATE(created_at) ORDER BY date ASC`),
      // Daily visitors 30d
      pool.query(`SELECT DATE(created_at) as date, COUNT(DISTINCT ip_hash) as visitors
        FROM page_views WHERE created_at >= NOW() - INTERVAL '30 days'
        GROUP BY DATE(created_at) ORDER BY date ASC`),
      // Top 10 pages 7d
      pool.query(`SELECT path, COUNT(*) as views FROM page_views
        WHERE created_at >= NOW() - INTERVAL '7 days'
        GROUP BY path ORDER BY views DESC LIMIT 10`),
      // Top 10 pages 30d
      pool.query(`SELECT path, COUNT(*) as views FROM page_views
        WHERE created_at >= NOW() - INTERVAL '30 days'
        GROUP BY path ORDER BY views DESC LIMIT 10`),
      // Top 5 referrers 30d
      pool.query(`SELECT referrer, COUNT(*) as visits FROM page_views
        WHERE created_at >= NOW() - INTERVAL '30 days'
          AND referrer IS NOT NULL AND referrer != ''
        GROUP BY referrer ORDER BY visits DESC LIMIT 5`),
      // Email signups 7d daily
      pool.query(`SELECT DATE(created_at) as date, COUNT(*) as signups
        FROM email_signups WHERE created_at >= NOW() - INTERVAL '7 days'
        GROUP BY DATE(created_at) ORDER BY date ASC`),
      // Email signups 30d daily
      pool.query(`SELECT DATE(created_at) as date, COUNT(*) as signups
        FROM email_signups WHERE created_at >= NOW() - INTERVAL '30 days'
        GROUP BY DATE(created_at) ORDER BY date ASC`)
    ]);

    const s7 = stats7.rows[0];
    const s30 = stats30.rows[0];

    // Helper: build CSS bar chart HTML
    function barChart(rows, valueKey, labelKey, colorVar) {
      if (!rows.length) return '<p style="color:#555;padding:1rem 0;">No data yet.</p>';
      const max = Math.max(...rows.map(r => parseInt(r[valueKey]) || 0), 1);
      return rows.map(r => {
        const val = parseInt(r[valueKey]) || 0;
        const pct = Math.round((val / max) * 100);
        const label = r[labelKey] instanceof Date
          ? r[labelKey].toISOString().slice(0, 10)
          : String(r[labelKey]).slice(0, 10);
        return `<div class="bar-row">
          <span class="bar-label">${label}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${colorVar};"></div></div>
          <span class="bar-val">${val.toLocaleString()}</span>
        </div>`;
      }).join('');
    }

    // Helper: table rows
    function tableRows(rows, col1Key, col2Key, col2Label) {
      if (!rows.length) return `<tr><td colspan="2" style="color:#555;text-align:center;padding:1rem;">No data yet.</td></tr>`;
      return rows.map((r, i) => `<tr>
        <td><span class="rank">${i + 1}</span> <span class="path-cell" title="${r[col1Key]}">${r[col1Key]}</span></td>
        <td class="num-cell">${parseInt(r[col2Key]).toLocaleString()}</td>
      </tr>`).join('');
    }

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Analytics Dashboard</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --bg: #0f0f0f;
      --surface: #1a1a1a;
      --surface2: #222;
      --border: #2a2a2a;
      --text: #e0e0e0;
      --muted: #888;
      --accent: #00c9a7;
      --accent2: #7b61ff;
      --warn: #ff9900;
    }
    body { background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; min-height: 100vh; }
    a { color: var(--accent); text-decoration: none; }
    .container { max-width: 1200px; margin: 0 auto; padding: 1.5rem 1rem 3rem; }

    /* Header */
    .header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .75rem; margin-bottom: 2rem; padding-bottom: 1rem; border-bottom: 1px solid var(--border); }
    .header h1 { font-size: 1.5rem; font-weight: 700; letter-spacing: -.5px; }
    .header h1 span { color: var(--accent); }
    .refresh-badge { font-size: .75rem; color: var(--muted); background: var(--surface); border: 1px solid var(--border); border-radius: 20px; padding: .3rem .75rem; }

    /* Period toggle */
    .period-bar { display: flex; gap: .5rem; margin-bottom: 1.75rem; }
    .period-btn { background: var(--surface); border: 1px solid var(--border); color: var(--muted); padding: .4rem 1rem; border-radius: 6px; cursor: pointer; font-size: .85rem; transition: all .15s; }
    .period-btn.active, .period-btn:hover { background: var(--accent); color: #000; border-color: var(--accent); font-weight: 600; }

    /* Stat cards */
    .stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem; margin-bottom: 2rem; }
    @media(max-width: 640px) { .stats-grid { grid-template-columns: 1fr; } }
    .stat-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1.25rem; }
    .stat-card .label { font-size: .75rem; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; margin-bottom: .5rem; }
    .stat-card .value { font-size: 2.25rem; font-weight: 700; line-height: 1; }
    .stat-card.pv .value { color: var(--accent); }
    .stat-card.uv .value { color: var(--accent2); }
    .stat-card.es .value { color: var(--warn); }

    /* Charts & tables section */
    .section { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1.25rem; margin-bottom: 1.25rem; }
    .section-title { font-size: .85rem; font-weight: 600; text-transform: uppercase; letter-spacing: .07em; color: var(--muted); margin-bottom: 1rem; }

    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 1.25rem; }
    @media(max-width: 768px) { .grid-2 { grid-template-columns: 1fr; } }

    /* Bar chart */
    .bar-row { display: flex; align-items: center; gap: .5rem; margin-bottom: .45rem; font-size: .8rem; }
    .bar-label { width: 72px; flex-shrink: 0; color: var(--muted); font-size: .72rem; text-align: right; }
    .bar-track { flex: 1; background: var(--surface2); border-radius: 3px; height: 18px; overflow: hidden; }
    .bar-fill { height: 100%; border-radius: 3px; transition: width .3s; }
    .bar-val { width: 40px; flex-shrink: 0; text-align: right; color: var(--text); }

    /* Tables */
    table { width: 100%; border-collapse: collapse; font-size: .85rem; }
    th { text-align: left; color: var(--muted); font-size: .72rem; text-transform: uppercase; letter-spacing: .05em; padding: .4rem .5rem; border-bottom: 1px solid var(--border); }
    td { padding: .5rem; border-bottom: 1px solid var(--border); vertical-align: middle; }
    tr:last-child td { border-bottom: none; }
    tr:hover td { background: var(--surface2); }
    .rank { display: inline-block; width: 1.5rem; height: 1.5rem; background: var(--border); border-radius: 4px; text-align: center; line-height: 1.5rem; font-size: .7rem; color: var(--muted); margin-right: .25rem; }
    .path-cell { font-family: monospace; font-size: .78rem; color: var(--accent); max-width: 280px; display: inline-block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
    .num-cell { text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; }

    /* Last updated */
    .footer { text-align: center; color: var(--muted); font-size: .75rem; margin-top: 2rem; }
  </style>
</head>
<body>
<div class="container">
  <div class="header">
    <h1>Analytics <span>Dashboard</span></h1>
    <span class="refresh-badge" id="countdown">Refreshes in 60s</span>
  </div>

  <div class="period-bar">
    <button class="period-btn active" onclick="setPeriod(7)" id="btn7">Last 7 Days</button>
    <button class="period-btn" onclick="setPeriod(30)" id="btn30">Last 30 Days</button>
  </div>

  <!-- Stats 7d -->
  <div class="stats-grid" id="stats7">
    <div class="stat-card pv"><div class="label">Page Views</div><div class="value">${parseInt(s7.pv).toLocaleString()}</div></div>
    <div class="stat-card uv"><div class="label">Unique Visitors</div><div class="value">${parseInt(s7.uv).toLocaleString()}</div></div>
    <div class="stat-card es"><div class="label">Email Signups</div><div class="value">${parseInt(s7.es).toLocaleString()}</div></div>
  </div>

  <!-- Stats 30d -->
  <div class="stats-grid" id="stats30" style="display:none">
    <div class="stat-card pv"><div class="label">Page Views</div><div class="value">${parseInt(s30.pv).toLocaleString()}</div></div>
    <div class="stat-card uv"><div class="label">Unique Visitors</div><div class="value">${parseInt(s30.uv).toLocaleString()}</div></div>
    <div class="stat-card es"><div class="label">Email Signups</div><div class="value">${parseInt(s30.es).toLocaleString()}</div></div>
  </div>

  <!-- Daily Visitors Charts -->
  <div class="section" id="chart7">
    <div class="section-title">Daily Visitors — Last 7 Days</div>
    ${barChart(daily7.rows, 'visitors', 'date', '#00c9a7')}
  </div>
  <div class="section" id="chart30" style="display:none">
    <div class="section-title">Daily Visitors — Last 30 Days</div>
    ${barChart(daily30.rows, 'visitors', 'date', '#00c9a7')}
  </div>

  <!-- Email Signup Trends -->
  <div class="section" id="signup7">
    <div class="section-title">Email Signup Trend — Last 7 Days</div>
    ${barChart(signups7.rows, 'signups', 'date', '#ff9900')}
  </div>
  <div class="section" id="signup30" style="display:none">
    <div class="section-title">Email Signup Trend — Last 30 Days</div>
    ${barChart(signups30.rows, 'signups', 'date', '#ff9900')}
  </div>

  <!-- Top Pages & Referrers -->
  <div class="grid-2">
    <div>
      <div class="section" id="pages7">
        <div class="section-title">Top Pages — 7 Days</div>
        <table>
          <thead><tr><th>Page</th><th style="text-align:right">Views</th></tr></thead>
          <tbody>${tableRows(pages7.rows, 'path', 'views', 'Views')}</tbody>
        </table>
      </div>
      <div class="section" id="pages30" style="display:none">
        <div class="section-title">Top Pages — 30 Days</div>
        <table>
          <thead><tr><th>Page</th><th style="text-align:right">Views</th></tr></thead>
          <tbody>${tableRows(pages30.rows, 'path', 'views', 'Views')}</tbody>
        </table>
      </div>
    </div>
    <div class="section">
      <div class="section-title">Top Referrers — 30 Days</div>
      <table>
        <thead><tr><th>Referrer</th><th style="text-align:right">Visits</th></tr></thead>
        <tbody>${tableRows(referrers7.rows, 'referrer', 'visits', 'Visits')}</tbody>
      </table>
    </div>
  </div>

  <div class="footer">Last loaded: ${new Date().toUTCString()} · Auto-refresh every 60s</div>
</div>

<script>
  // Period toggle
  function setPeriod(days) {
    const is7 = days === 7;
    document.getElementById('stats7').style.display = is7 ? '' : 'none';
    document.getElementById('stats30').style.display = is7 ? 'none' : '';
    document.getElementById('chart7').style.display = is7 ? '' : 'none';
    document.getElementById('chart30').style.display = is7 ? 'none' : '';
    document.getElementById('signup7').style.display = is7 ? '' : 'none';
    document.getElementById('signup30').style.display = is7 ? 'none' : '';
    document.getElementById('pages7').style.display = is7 ? '' : 'none';
    document.getElementById('pages30').style.display = is7 ? 'none' : '';
    document.getElementById('btn7').classList.toggle('active', is7);
    document.getElementById('btn30').classList.toggle('active', !is7);
  }

  // Auto-refresh countdown
  let secs = 60;
  const badge = document.getElementById('countdown');
  const tick = setInterval(() => {
    secs--;
    badge.textContent = 'Refreshes in ' + secs + 's';
    if (secs <= 0) { clearInterval(tick); location.reload(); }
  }, 1000);
</script>
</body>
</html>`;

    res.set('Cache-Control', 'no-cache, no-store, must-revalidate').send(html);
  } catch (err) {
    console.error('Admin analytics error:', err.message);
    res.status(500).set('Content-Type', 'text/html').send(`<pre style="background:#0f0f0f;color:#ff4444;padding:2rem;">Error: ${err.message}</pre>`);
  }
});

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});
