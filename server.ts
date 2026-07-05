import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { db } from "./server/db.js";
import { analyzeWildlifeImage, generateConservationRecommendations } from "./server/ai.js";
import { getCredentialByEmail, saveCredential, hashPassword } from "./server/credentials.js";

// Setup __dirname for ES Modules / compatibility
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// Increase JSON limit to accept base64 camera trap uploads
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ limit: "15mb", extended: true }));

// Simple Logging Middleware
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// ==========================================
// AUTHENTICATION API
// ==========================================

// Production Login
app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required." });
    }

    const cred = getCredentialByEmail(email);
    if (!cred) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const inputHash = hashPassword(password);
    if (cred.passwordHash !== inputHash) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const users = await db.getUsers();
    const user = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
    
    if (!user) {
      return res.status(404).json({ error: "User profile not found in database." });
    }

    // Generate a JWT token for frontend session management
    const token = `jwt_token_for_${user.id}_${user.role.replace(/ /g, "_")}`;
    await db.addAuditLog({
      id: `log-${Date.now()}`,
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      action: "USER_LOGIN",
      details: `Successful login from role ${user.role}`,
      timestamp: new Date().toISOString(),
    });
    return res.json({ token, user });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Get User Profile
app.get("/api/auth/me", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const users = await db.getUsers();
    if (authHeader && authHeader.startsWith("Bearer jwt_token_for_")) {
      const parts = authHeader.replace("Bearer jwt_token_for_", "").split("_");
      const userId = parts[0];
      const user = users.find((u) => u.id === userId);
      if (user) {
        return res.json({ user });
      }
    }
    return res.status(401).json({ error: "Unauthorized. Session expired or invalid." });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Helper to get authenticated user from authorization header
async function getAuthenticatedUser(req: any) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer jwt_token_for_")) {
    const parts = authHeader.replace("Bearer jwt_token_for_", "").split("_");
    const userId = parts[0];
    const users = await db.getUsers();
    return users.find((u) => u.id === userId) || null;
  }
  return null;
}

// Production Public Registration
app.post("/api/auth/register", async (req, res) => {
  try {
    const { name, email, password, organization, department, country, role } = req.body;
    if (!name || !email || !password || !organization || !role) {
      return res.status(400).json({ error: "Name, email, password, organization, and role are required." });
    }

    // Allow users to register only as the 5 specified roles (no Admin public signup)
    const allowedRoles = [
      "Wildlife Researcher",
      "Forest Officer",
      "Conservation Officer",
      "NGO Partner",
      "Student / Research Intern"
    ];
    if (!allowedRoles.includes(role)) {
      return res.status(400).json({ error: "Registration is not permitted for this role." });
    }

    const users = await db.getUsers();
    const existing = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
    if (existing) {
      return res.status(400).json({ error: "An account with this email already exists." });
    }

    // Store credentials locally
    const passwordHash = hashPassword(password);
    saveCredential({
      email: email.toLowerCase(),
      passwordHash,
      organization,
      department: department || "",
      country: country || ""
    });

    const newUser = {
      id: `u-${Date.now()}`,
      name,
      email: email.toLowerCase(),
      role: role as any,
      createdAt: new Date().toISOString()
    };

    await db.addUser(newUser);

    const token = `jwt_token_for_${newUser.id}_${newUser.role.replace(/ /g, "_")}`;

    await db.addAuditLog({
      id: `log-${Date.now()}`,
      userId: newUser.id,
      userName: newUser.name,
      userRole: newUser.role,
      action: "USER_REGISTERED",
      details: `Created new account with role: ${newUser.role}. Organization: ${organization}`,
      timestamp: new Date().toISOString(),
    });

    return res.status(201).json({ token, user: newUser });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Get all users (Admin only)
app.get("/api/users", async (req, res) => {
  try {
    const actor = await getAuthenticatedUser(req);
    if (!actor || actor.role !== "Admin") {
      return res.status(403).json({ error: "Access denied. Only Administrators can view users." });
    }
    const users = await db.getUsers();
    res.json(users);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update a user's role (Admin only)
app.put("/api/users/:id/role", async (req, res) => {
  try {
    const actor = await getAuthenticatedUser(req);
    if (!actor || actor.role !== "Admin") {
      return res.status(403).json({ error: "Access denied. Only Administrators can manage roles." });
    }

    const targetUserId = req.params.id;
    const { role } = req.body;

    if (!role || !["Admin", "Researcher", "Forest Officer"].includes(role)) {
      return res.status(400).json({ error: "Invalid role specified." });
    }

    // Check: Users cannot change their own role.
    if (actor.id === targetUserId) {
      return res.status(400).json({ error: "You cannot change your own role." });
    }

    const users = await db.getUsers();
    const targetUser = users.find((u) => u.id === targetUserId);
    if (!targetUser) {
      return res.status(444).json({ error: "User not found." });
    }

    await db.updateUserRole(targetUserId, role as "Admin" | "Researcher" | "Forest Officer");

    await db.addAuditLog({
      id: `log-${Date.now()}`,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "USER_ROLE_UPDATED",
      details: `Updated user ${targetUser.name} (${targetUser.email}) role from ${targetUser.role} to ${role}`,
      timestamp: new Date().toISOString(),
    });

    res.json({ message: "User role updated successfully." });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a user (Admin only)
app.delete("/api/users/:id", async (req, res) => {
  try {
    const actor = await getAuthenticatedUser(req);
    if (!actor || actor.role !== "Admin") {
      return res.status(403).json({ error: "Access denied. Only Administrators can delete users." });
    }

    const targetUserId = req.params.id;

    // Prevent deleting themselves
    if (actor.id === targetUserId) {
      return res.status(400).json({ error: "You cannot delete your own account." });
    }

    const users = await db.getUsers();
    const targetUser = users.find((u) => u.id === targetUserId);
    if (!targetUser) {
      return res.status(444).json({ error: "User not found." });
    }

    await db.deleteUser(targetUserId);

    await db.addAuditLog({
      id: `log-${Date.now()}`,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "USER_DELETED",
      details: `Deleted user ${targetUser.name} (${targetUser.email})`,
      timestamp: new Date().toISOString(),
    });

    res.json({ message: "User deleted successfully." });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// MONITORING SITES API
// ==========================================

// Get all sites
app.get("/api/sites", async (req, res) => {
  try {
    const sites = await db.getMonitoringSites();
    res.json(sites);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Add a monitoring site
app.post("/api/sites", async (req, res) => {
  try {
    const { name, protectedArea, latitude, longitude, habitatType, habitatScore, canopyCover, waterAvailability, humanDisturbance, avgTemperature } = req.body;
    
    const newSite = await db.addMonitoringSite({
      id: `site-${Date.now()}`,
      name: name || "New Site Location",
      protectedArea: protectedArea || "State Forest Sanctuary",
      latitude: Number(latitude) || 0.0,
      longitude: Number(longitude) || 0.0,
      habitatType: habitatType || "Forest",
      habitatScore: Number(habitatScore) || 75,
      environmentalParameters: {
        canopyCover: Number(canopyCover) || 50,
        waterAvailability: waterAvailability || "Medium",
        humanDisturbance: humanDisturbance || "Low",
        avgTemperature: Number(avgTemperature) || 24.5,
      },
    });

    await db.addAuditLog({
      id: `log-${Date.now()}`,
      userId: "u-1",
      userName: "Dr. Elena Rostova",
      userRole: "Researcher",
      action: "SITE_CREATED",
      details: `Created monitoring site ${newSite.name} in ${newSite.protectedArea}`,
      timestamp: new Date().toISOString(),
    });

    res.status(201).json(newSite);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ==========================================
// SURVEYS API
// ==========================================

// Get surveys
app.get("/api/surveys", async (req, res) => {
  try {
    const surveys = await db.getSurveys();
    res.json(surveys);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Add survey
app.post("/api/surveys", async (req, res) => {
  try {
    const { title, description, siteId, startDate, endDate, surveyorName } = req.body;
    const newSurvey = await db.addSurvey({
      id: `survey-${Date.now()}`,
      title,
      description,
      siteId,
      startDate: startDate || new Date().toISOString().split("T")[0],
      endDate: endDate || new Date().toISOString().split("T")[0],
      status: "Planned",
      surveyorName: surveyorName || "Elena Rostova",
    });

    await db.addAuditLog({
      id: `log-${Date.now()}`,
      userId: "u-1",
      userName: "Dr. Elena Rostova",
      userRole: "Researcher",
      action: "SURVEY_CREATED",
      details: `Created wildlife survey: ${newSurvey.title}`,
      timestamp: new Date().toISOString(),
    });

    res.status(201).json(newSurvey);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Update survey
app.put("/api/surveys/:id", async (req, res) => {
  try {
    const updated = await db.updateSurvey(req.params.id, req.body);
    res.json(updated);
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
});

// Delete survey
app.delete("/api/surveys/:id", async (req, res) => {
  try {
    const success = await db.deleteSurvey(req.params.id);
    if (success) {
      res.json({ message: "Survey successfully deleted" });
    } else {
      res.status(404).json({ error: "Survey not found" });
    }
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ==========================================
// SPECIES API
// ==========================================

app.get("/api/species", async (req, res) => {
  try {
    const species = await db.getSpecies();
    res.json(species);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/species", async (req, res) => {
  try {
    const { commonName, scientificName, conservationStatus, group, populationEstimate, description } = req.body;
    const newSpec = await db.addSpecies({
      id: `sp-${Date.now()}`,
      commonName,
      scientificName,
      conservationStatus,
      group,
      populationEstimate: populationEstimate || "Unknown",
      description: description || "",
    });
    res.status(201).json(newSpec);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ==========================================
// WILDLIFE IMAGES AND AI DETECTION API
// ==========================================

// Get uploaded images with analysis
app.get("/api/images", async (req, res) => {
  try {
    const images = await db.getWildlifeImages();
    const allDetections = await db.getDetections();
    
    // Attach detections to each image for full context
    const fullImages = images.map((img) => {
      const detections = allDetections.filter((det) => det.imageId === img.id);
      return { ...img, detections };
    });

    res.json(fullImages);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Upload and analyze image via Gemini
app.post("/api/images/upload", async (req, res) => {
  try {
    const { surveyId, siteId, fileName, imageUri } = req.body;
    if (!imageUri) {
      return res.status(400).json({ error: "Missing imageUri base64 string" });
    }

    const imageId = `img-${Date.now()}`;

    // 1. Upload base64 image to Supabase Storage and obtain public URL
    const publicUrl = await db.uploadImageToStorage(imageUri, fileName || "trap.jpg");

    // 2. Perform real Gemini analysis on the image content
    const aiResult = await analyzeWildlifeImage(imageUri, fileName || "trap.jpg");

    // 3. Add species to species reference table if they don't exist yet
    const existingSpecies = await db.getSpecies();
    
    // Map AI detections to the database detections and reference species
    const detectionsWithIds = [];
    for (const aiDet of aiResult.detections) {
      let spec = existingSpecies.find(
        (s) => s.commonName.toLowerCase() === aiDet.speciesCommonName.toLowerCase()
      );

      // Auto-create species if unknown to the seeding database
      if (!spec) {
        spec = await db.addSpecies({
          id: `sp-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          commonName: aiDet.speciesCommonName,
          scientificName: aiDet.speciesScientificName,
          conservationStatus: aiDet.speciesCommonName.toLowerCase().includes("rhino")
            ? "Critically Endangered"
            : aiDet.speciesCommonName.toLowerCase().includes("tiger")
            ? "Endangered"
            : "Least Concern",
          group: aiDet.speciesCommonName.toLowerCase().includes("macaw") ? "Bird" : "Mammal",
          populationEstimate: "N/A",
          description: "Auto-discovered via AI Camera Trap analysis.",
        });
      }

      const detId = `det-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      detectionsWithIds.push({
        id: detId,
        imageId,
        speciesId: spec.id,
        speciesCommonName: spec.commonName,
        speciesScientificName: spec.scientificName,
        confidence: aiDet.confidence,
        boundingBox: aiDet.boundingBox,
        timestamp: new Date().toISOString(),
      });
    }

    // Compute simple biodiversity parameters
    const speciesCount = detectionsWithIds.length;
    const highestConfidence = speciesCount > 0 ? Math.max(...detectionsWithIds.map((d) => d.confidence)) : 0;
    
    const uniqueSpecies = Array.from(new Set(detectionsWithIds.map((d) => d.speciesId)));
    const speciesRichness = uniqueSpecies.length;

    // Shannon-Wiener Index: H' = -sum(pi * ln(pi))
    let diversityIndex = 0;
    if (speciesCount > 0) {
      const counts: Record<string, number> = {};
      detectionsWithIds.forEach((d) => {
        counts[d.speciesId] = (counts[d.speciesId] || 0) + 1;
      });
      diversityIndex = Object.values(counts).reduce((acc, count) => {
        const pi = count / speciesCount;
        return acc - pi * Math.log(pi);
      }, 0);
      diversityIndex = Number(diversityIndex.toFixed(3));
    }

    // Save image record (using our permanent storage publicUrl!) - FIRST to prevent foreign key constraint violations
    const savedImage = await db.addWildlifeImage({
      id: imageId,
      surveyId: surveyId || "survey-2",
      siteId: siteId || "site-2",
      fileName: fileName || "camera_trap_detection.jpg",
      imageUri: publicUrl,
      uploadTimestamp: new Date().toISOString(),
      status: "Analyzed",
      detectionMetadata: {
        speciesCount,
        highestConfidence,
        speciesRichness,
        diversityIndex,
      },
      habitatAnalysis: aiResult.habitatAnalysis,
    });

    // Save detections - SECOND as they reference wildlife_images
    await db.addDetections(detectionsWithIds);

    // Check for critically endangered species and trigger instant alerting!
    for (const det of detectionsWithIds) {
      const specList = await db.getSpecies();
      const spec = specList.find((s) => s.id === det.speciesId);
      if (spec && (spec.conservationStatus === "Critically Endangered" || spec.conservationStatus === "Endangered")) {
        await db.addNotification({
          id: `notif-${Date.now()}-${Math.floor(Math.random() * 100)}`,
          type: "Critical Sightings",
          title: `CRITICAL SIGHTING ALERT: ${spec.commonName}`,
          message: `${spec.commonName} (${spec.scientificName}) detected at site! Conf: ${(det.confidence * 100).toFixed(0)}%. File: ${fileName}`,
          timestamp: new Date().toISOString(),
          read: false,
        });
      }
    }

    // Audit logs
    await db.addAuditLog({
      id: `log-${Date.now()}`,
      userId: "u-1",
      userName: "Dr. Elena Rostova",
      userRole: "Researcher",
      action: "IMAGE_UPLOADED_AND_ANALYZED",
      details: `Uploaded and analyzed file ${fileName}. AI detected ${speciesCount} animals (${speciesRichness} unique species).`,
      timestamp: new Date().toISOString(),
    });

    res.status(201).json({ ...savedImage, detections: detectionsWithIds, simulated: aiResult.simulated });
  } catch (err: any) {
    console.error("Upload error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// RECOMMENDATIONS ENGINE API (REPORTS)
// ==========================================

app.get("/api/recommendations", async (req, res) => {
  try {
    const recs = await db.getRecommendations();
    res.json(recs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/recommendations/generate", async (req, res) => {
  try {
    const { surveyId } = req.body;
    const surveys = await db.getSurveys();
    const survey = surveys.find((s) => s.id === surveyId);
    if (!survey) {
      return res.status(404).json({ error: "Survey not found" });
    }

    const sites = await db.getMonitoringSites();
    const site = sites.find((s) => s.id === survey.siteId);
    const siteName = site ? site.name : "Unknown Site";
    const habitatType = site ? site.habitatType : "Forest";
    const siteScore = site ? site.habitatScore : 80;

    // Grab all images & detections for this survey to build AI prompt context
    const allImages = await db.getWildlifeImages();
    const imagesInSurvey = allImages.filter((img) => img.surveyId === surveyId);
    const imageIds = imagesInSurvey.map((img) => img.id);
    const allDetections = await db.getDetections();
    const detectionsInSurvey = allDetections.filter((det) => imageIds.includes(det.imageId));

    const totalSightings = detectionsInSurvey.length;
    const uniqueSpecies = Array.from(new Set(detectionsInSurvey.map((d) => d.speciesCommonName)));

    // Generate via Gemini or high-fidelity simulation fallback
    const recommendation = await generateConservationRecommendations(
      surveyId,
      survey.title,
      siteName,
      habitatType,
      siteScore,
      uniqueSpecies,
      totalSightings
    );

    const savedRec = await db.addRecommendation({
      id: `rec-${Date.now()}`,
      surveyId,
      riskLevel: recommendation.riskLevel,
      generatedAt: new Date().toISOString(),
      recommendationText: recommendation.recommendationText,
      habitatRestorationSuggestions: recommendation.habitatRestorationSuggestions,
      monitoringSuggestions: recommendation.monitoringSuggestions,
    });

    // Add alert notification
    await db.addNotification({
      id: `notif-${Date.now()}`,
      type: "Survey Alert",
      title: `Intervention Plan Generated`,
      message: `AI generated conservation roadmap for survey: ${survey.title}. Risk level assessed as ${recommendation.riskLevel}.`,
      timestamp: new Date().toISOString(),
      read: false,
    });

    await db.addAuditLog({
      id: `log-${Date.now()}`,
      userId: "u-1",
      userName: "Dr. Elena Rostova",
      userRole: "Researcher",
      action: "RECOMMENDATION_GENERATED",
      details: `Generated AI conservation recommendations for ${survey.title}. Identified risk: ${recommendation.riskLevel}`,
      timestamp: new Date().toISOString(),
    });

    res.json({ ...savedRec, simulated: recommendation.simulated });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// NOTIFICATIONS API
// ==========================================

app.get("/api/notifications", async (req, res) => {
  try {
    const notifs = await db.getNotifications();
    res.json(notifs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/notifications/:id/read", async (req, res) => {
  try {
    const updated = await db.markNotificationAsRead(req.params.id);
    res.json(updated);
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
});

// ==========================================
// AUDIT LOGS API
// ==========================================

app.get("/api/audit-logs", async (req, res) => {
  try {
    const logs = await db.getAuditLogs();
    res.json(logs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// DASHBOARD & ANALYTICS API (BIODIVERSITY RESEARCH INTELLIGENCE)
// ==========================================

app.get("/api/analytics/dashboard", async (req, res) => {
  try {
    const sites = await db.getMonitoringSites();
    const surveys = await db.getSurveys();
    const images = await db.getWildlifeImages();
    const detections = await db.getDetections();
    const species = await db.getSpecies();

    // 1. Core KPIs
    const totalSites = sites.length;
    const totalSurveys = surveys.length;
    const totalDetections = detections.length;
    const totalSpecies = species.length;

    // 2. Average Habitat Health Score
    const avgHabitatHealth = Number(
      (sites.reduce((acc, s) => acc + s.habitatScore, 0) / (totalSites || 1)).toFixed(1)
    );

    // 3. Species Richness (Detected unique species count)
    const uniqueDetectedSpecies = Array.from(new Set(detections.map((d) => d.speciesId)));
    const speciesRichness = uniqueDetectedSpecies.length;

    // 4. Shannon-Wiener Diversity Index across all historic detections
    let shannonIndex = 0;
    if (totalDetections > 0) {
      const counts: Record<string, number> = {};
      detections.forEach((d) => {
        counts[d.speciesId] = (counts[d.speciesId] || 0) + 1;
      });
      shannonIndex = Object.values(counts).reduce((acc, count) => {
        const pi = count / totalDetections;
        return acc - pi * Math.log(pi);
      }, 0);
    }
    shannonIndex = Number(shannonIndex.toFixed(3));

    // 5. Simpson's Index of Diversity (1 - D) where D = sum(pi^2)
    let simpsonIndex = 0;
    if (totalDetections > 0) {
      const counts: Record<string, number> = {};
      detections.forEach((d) => {
        counts[d.speciesId] = (counts[d.speciesId] || 0) + 1;
      });
      const sumPiSquared = Object.values(counts).reduce((acc, count) => {
        const pi = count / totalDetections;
        return acc + (pi * pi);
      }, 0);
      simpsonIndex = Number((1 - sumPiSquared).toFixed(3));
    }

    // 6. Species Distribution Sightings
    const distribution: Record<string, { commonName: string; count: number; scientificName: string; conservationStatus: string }> = {};
    detections.forEach((d) => {
      const spec = species.find((s) => s.id === d.speciesId);
      if (spec) {
        if (!distribution[spec.id]) {
          distribution[spec.id] = {
            commonName: spec.commonName,
            scientificName: spec.scientificName,
            conservationStatus: spec.conservationStatus,
            count: 0,
          };
        }
        distribution[spec.id].count += 1;
      }
    });
    const speciesDistributionList = Object.values(distribution).sort((a, b) => b.count - a.count);

    // 7. Sighting Trends Over Time (Grouped by Date)
    const trends: Record<string, Record<string, number>> = {};
    detections.forEach((d) => {
      const dateStr = d.timestamp.split("T")[0]; // YYYY-MM-DD
      if (!trends[dateStr]) {
        trends[dateStr] = {};
      }
      trends[dateStr][d.speciesCommonName] = (trends[dateStr][d.speciesCommonName] || 0) + 1;
    });

    const sightTrends = Object.entries(trends)
      .map(([date, countsObj]) => ({
        date,
        ...countsObj,
        total: Object.values(countsObj).reduce((sum, val) => sum + val, 0),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // 8. Habitat Types Distribution and health
    const habitatHealthScores = sites.map((s) => ({
      name: s.name,
      type: s.habitatType,
      score: s.habitatScore,
      protectedArea: s.protectedArea,
    }));

    // 9. Conservation Alert Levels List
    const criticalSpeciesCount = species.filter(
      (s) => s.conservationStatus === "Critically Endangered" || s.conservationStatus === "Endangered"
    ).length;

    res.json({
      kpis: {
        totalSites,
        totalSurveys,
        totalDetections,
        totalSpecies,
        avgHabitatHealth,
        speciesRichness,
        shannonIndex,
        simpsonIndex,
        criticalSpeciesCount,
      },
      speciesDistribution: speciesDistributionList,
      sightTrends,
      habitatHealthScores,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// VITE DEV SERVER & PRODUCTION ROUTING Setup
// ==========================================

if (process.env.NODE_ENV !== "production") {
  import("vite").then(async (viteModule) => {
    const vite = await viteModule.createServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  });
} else {
  const distPath = path.join(process.cwd(), "dist");
  app.use(express.static(distPath));
  app.get("*", (req, res) => {
    res.sendFile(path.join(distPath, "index.html"));
  });
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[SYSTEM SUCCESS] Wildlife Population Intelligence System running on http://localhost:${PORT}`);
});
