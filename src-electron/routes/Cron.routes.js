import { Router } from "express";
import { getDB } from "../database.js";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import { sendCommandToFrontend } from "../electron-main.js";
import cron from "node-cron";
import { extractTrayAmount } from "../cron/ExtractTrayAmount.js";
import { extractWMS } from "../cron/ExtractWMS.js";
import { extractSAV } from "../cron/ExtractSAV.js";
import { sendKPI } from "../cron/SendKPI.js";
import { cleanDB } from "../cron/CleanDB.js";
import { autoGroupAlarmsJob } from "../cron/AutoGroupAlarms.js";
import { sendAlarmReport } from "../cron/SendAlarmReport.js";
import { startTunnel } from "../cloudflareTunnel.js";
import { executeMvnSelect } from "../mvn.js";

dayjs.extend(utc);

const router = Router();

// Map pour stocker les références des cron jobs actifs
const activeCronJobs = new Map();

// Intervalle de polling pour la queue (5 secondes)
let queuePollingInterval = null;

/**
 * Fonction réutilisable pour exécuter une action de job avec des arguments
 */
async function executeJobAction(action, args = {}) {
  console.log(`Executing job action: ${action}`, args);

  switch (action) {
    case "extractTrayAmount":
      const date = args.date || dayjs().subtract(1, "day").format("YYYY-MM-DD");
      const headless = args.headless !== undefined ? args.headless : true;
      const retryCount = args.retryCount || 0;
      return await extractTrayAmount(date, headless, retryCount);

    case "extractWMS":
      return await extractWMS(args.date, args.retryCount || 0);

    case "extractSAV":
      return await extractSAV(args.date, args.retryCount || 0);

    case "sendKPI":
      const options = args || {};
      return await sendKPI(options);

    case "cleanDB":
      return await cleanDB(args.retryCount || 0);

    case "autoGroupAlarms":
      return await autoGroupAlarmsJob(args.retryCount || 0);

    case "sendAlarmReport":
      return await sendAlarmReport(args.retryCount || 0, args.date || null);

    case "executeMvnQuery":
      // Exécuté uniquement par le PC BOT (seule instance à avoir accès au
      // réseau MVN/Oracle) — voir Database.routes.js pour l'enfilage du job
      // depuis la console DEV et le polling du résultat.
      return await executeMvnSelect(args.sql);

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

/**
 * Traiter la queue de jobs en attente
 */
async function processJobQueue() {
  const db = getDB();
  try {
    // Vérifier s'il y a déjà un job en cours d'exécution
    const runningJobs = await db.models.JobQueue.findAll({
      where: { status: "running" },
    });

    if (runningJobs.length > 0) {
      console.log(
        `Skipping queue processing: ${runningJobs.length} job(s) already running`
      );
      return;
    }

    const pendingJobs = await db.models.JobQueue.findAll({
      where: {
        status: "pending",
        [db.Sequelize.Op.or]: [
          { scheduledFor: null },
          { scheduledFor: { [db.Sequelize.Op.lte]: new Date() } },
        ],
      },
      order: [["createdAt", "ASC"]],
      limit: 1,
    });

    if (pendingJobs.length === 0) return;

    const job = pendingJobs[0];
    console.log(`Processing queued job: ${job.jobName} (ID: ${job.id})`);

    // Mettre à jour le statut à "running"
    await job.update({
      status: "running",
      startedAt: new Date(),
    });

    try {
      // Exécuter le job avec les args (incluant retryCount)
      const actionResult = await executeJobAction(job.action, job.args || {});

      // Marquer comme complété. Le résultat n'est conservé que pour les
      // actions qui en produisent un exploitable par l'appelant (ex:
      // executeMvnQuery) — les autres jobs renvoient undefined et JobQueue.result
      // reste null, pour ne pas alourdir la table sans raison.
      const MAX_STORED_RESULTS = 5000;
      let storedResult = actionResult ?? null;
      if (Array.isArray(storedResult) && storedResult.length > MAX_STORED_RESULTS) {
        storedResult = storedResult.slice(0, MAX_STORED_RESULTS);
      }

      await job.update({
        status: "completed",
        completedAt: new Date(),
        result: storedResult,
      });

      console.log(`Job completed: ${job.jobName} (ID: ${job.id})`);
    } catch (error) {
      console.error(`Job failed: ${job.jobName} (ID: ${job.id})`, error);

      // Vérifier si on doit retry
      const currentRetryCount = (job.args && job.args.retryCount) || 0;
      const maxRetries = 5;

      if (currentRetryCount < maxRetries) {
        // Créer un nouveau job avec retryCount incrémenté et délai de 10 minutes
        const newArgs = {
          ...(job.args || {}),
          retryCount: currentRetryCount + 1,
        };

        const retryDelay = 10; // minutes
        const scheduledFor = new Date(Date.now() + retryDelay * 60 * 1000);

        await db.models.JobQueue.create({
          jobName: `${job.jobName} (Retry ${currentRetryCount + 1})`,
          action: job.action,
          args: newArgs,
          requestedBy: job.requestedBy,
          scheduledFor: scheduledFor,
        });

        console.log(
          `Scheduled retry ${currentRetryCount + 1}/${maxRetries} for job: ${
            job.jobName
          } at ${scheduledFor.toLocaleString()}`
        );

        // Marquer le job actuel comme échoué mais avec info de retry
        await job.update({
          status: "failed",
          error: `${error.message} (Retry ${
            currentRetryCount + 1
          }/${maxRetries} scheduled)`,
          completedAt: new Date(),
        });
      } else {
        // Max retries atteint, marquer comme échoué définitivement
        await job.update({
          status: "failed",
          error: `${error.message} (Max retries reached: ${maxRetries})`,
          completedAt: new Date(),
        });
      }
    }
  } catch (error) {
    console.error("Error processing job queue:", error);
  }
}

/**
 * Fige la date cible ("hier") au moment de la mise en file pour les actions qui
 * la calculent sinon à l'exécution. Sans ça, un job resté en attente (bot éteint,
 * queue bloquée) ou ses retries tournent un autre jour et extraient la mauvaise
 * date. Les retries recopient les args, donc la date est conservée.
 */
function withTargetDate(action, args) {
  if (action !== "extractTrayAmount" || (args && args.date)) return args;
  return {
    ...(args || {}),
    date: dayjs().subtract(1, "day").format("YYYY-MM-DD"),
  };
}

/**
 * Parse les arguments d'un job depuis la chaîne "key:value,key2:value2"
 */
function parseJobArgs(argsString) {
  const parsed = {};
  if (!argsString) return parsed;
  try {
    argsString.split(",").forEach((arg) => {
      const [key, value] = arg.split(":").map((s) => s.trim());
      if (value === "true") parsed[key] = true;
      else if (value === "false") parsed[key] = false;
      else if (!isNaN(value)) parsed[key] = Number(value);
      else parsed[key] = value;
    });
  } catch (e) {
    console.error("Error parsing job args:", e);
  }
  return parsed;
}

/**
 * Retourne la dernière heure de déclenchement prévue aujourd'hui (UTC) si elle est déjà passée,
 * ou null si le cron n'a pas encore dû se déclencher aujourd'hui.
 * Supporte uniquement les expressions cron "minute hour * * *" (déclenchement quotidien fixe).
 */
function getLastTriggerToday(cronExpression) {
  try {
    const parts = cronExpression.trim().split(/\s+/);
    if (parts.length !== 5) return null;

    const [minutePart, hourPart, dom, month, dow] = parts;

    // On ne gère le rattrapage que pour les crons à heure fixe (pas d'intervalles */n)
    if (
      minutePart.includes("*") ||
      minutePart.includes("/") ||
      hourPart.includes("*") ||
      hourPart.includes("/")
    ) {
      return null;
    }

    const minute = parseInt(minutePart, 10);
    const hour = parseInt(hourPart, 10);
    if (isNaN(minute) || isNaN(hour)) return null;

    const nowUtc = dayjs.utc();
    const triggerToday = nowUtc.startOf("day").hour(hour).minute(minute).second(0);

    // Le cron était prévu aujourd'hui et l'heure est déjà passée
    if (triggerToday.isBefore(nowUtc)) {
      return triggerToday.toDate();
    }
    return null;
  } catch (e) {
    console.error("Error computing last trigger:", e);
    return null;
  }
}

router.post("/initialize", async (req, res) => {
  const db = getDB();
  const { user } = req.body;
  if (!user) {
    res.status(400).json({ error: "No user provided" });
    return;
  }

  try {
    // Get the user
    const user_ = await db.models.Users.findOne({
      where: {
        username: user,
      },
      include: {
        model: db.models.UserAccess,
        attributes: ["menuId"],
      },
    });
    if (!user_) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    // Control if the user is a bot
    if (!user_.isBot) {
      res.status(403).json({ error: "User not authorized" });
      return;
    }

    startTunnel().catch((error) => {
      console.error("Error while starting Cloudflare tunnel:", error);
    });

    console.log("Initializing cron jobs for user:", user);

    // Arrêter tous les jobs existants avant de réinitialiser
    activeCronJobs.forEach((task, jobName) => {
      console.log(`Stopping existing cron job: ${jobName}`);
      task.stop();
    });
    activeCronJobs.clear();

    // Arrêter le polling de la queue s'il existe
    if (queuePollingInterval) {
      clearInterval(queuePollingInterval);
      queuePollingInterval = null;
    }

    const cronJobs = await db.models.CronJobs.findAll({
      where: {
        enabled: true,
      },
    });

    const missedJobs = [];

    for (const job of cronJobs) {
      // Normaliser l'expression cron (supprimer les espaces multiples)
      const cronExpression = job.cronExpression.trim().replace(/\s+/g, " ");

      // Valider l'expression cron
      if (!cron.validate(cronExpression)) {
        console.error(
          `Invalid cron expression for ${job.jobName}: ${cronExpression}`
        );
        continue;
      }

      console.log(`Starting cron job: ${job.jobName} (${cronExpression})`);

      const task = cron.schedule(cronExpression, async () => {
        console.log(`Cron triggered: ${job.jobName}, enqueuing...`);
        try {
          const currentDb = getDB();
          const parsedArgs = parseJobArgs(job.args);
          await currentDb.models.JobQueue.create({
            jobName: job.jobName,
            action: job.action,
            args: withTargetDate(job.action, { ...parsedArgs, retryCount: 0 }),
            requestedBy: null,
            scheduledFor: null,
          });
          console.log(`Job enqueued successfully: ${job.jobName}`);
        } catch (err) {
          console.error(`Failed to enqueue cron job ${job.jobName}:`, err);
        }
      });

      activeCronJobs.set(job.jobName, task);

      // Vérifier si le cron aurait dû se déclencher aujourd'hui avant maintenant (UTC)
      const lastExpectedTrigger = getLastTriggerToday(cronExpression);
      if (lastExpectedTrigger) {
        const startOfDay = dayjs.utc().startOf("day").toDate();
        const alreadyQueued = await db.models.JobQueue.findOne({
          where: {
            action: job.action,
            createdAt: { [db.Sequelize.Op.gte]: startOfDay },
          },
        });
        if (!alreadyQueued) {
          console.log(
            `Missed cron detected: ${job.jobName} (should have run at ${lastExpectedTrigger.toISOString()}), enqueuing catch-up job...`
          );
          missedJobs.push(job);
        }
      }
    }

    // Démarrer le polling de la queue de jobs (toutes les 15 secondes)
    queuePollingInterval = setInterval(processJobQueue, 15000);
    console.log("Job queue polling started (every 15 seconds)");

    // Enqueue les jobs manqués après avoir démarré le polling
    for (const job of missedJobs) {
      const parsedArgs = parseJobArgs(job.args);
      await db.models.JobQueue.create({
        jobName: `${job.jobName} (catch-up)`,
        action: job.action,
        args: withTargetDate(job.action, { ...parsedArgs, retryCount: 0 }),
        requestedBy: null,
        scheduledFor: null,
      });
      console.log(`Catch-up job created for: ${job.jobName}`);
    }

    console.log("Cron jobs initialized successfully");
    res.json({
      message: "Cron jobs initialized successfully",
      jobsCount: activeCronJobs.size,
      catchUpJobs: missedJobs.map((j) => j.jobName),
    });
  } catch (error) {
    console.error("Error initializing cron jobs:", error);
    res.status(500).json({ error: error.message });
  }
});
// Get a list of all cron jobs
router.get("/", async (req, res) => {
  const db = getDB();
  try {
    const cronJobs = await db.models.CronJobs.findAll({
      order: [["jobName", "ASC"]],
    });
    res.json(cronJobs);
  } catch (error) {
    console.error("Error fetching cron jobs:", error);
    res.status(500).json({ error: error.message });
  }
});

// Demander l'exécution d'un job (pour les utilisateurs)
router.post("/request-job", async (req, res) => {
  const db = getDB();
  const { action, args, userId } = req.body;

  if (!action) {
    res.status(400).json({ error: "Action is required" });
    return;
  }

  if (!userId) {
    res.status(400).json({ error: "userId is required" });
    return;
  }

  try {
    // Vérifier que le job existe
    const cronJob = await db.models.CronJobs.findOne({
      where: { action },
    });

    if (!cronJob) {
      res.status(404).json({ error: "Cron job not found for this action" });
      return;
    }

    // Créer une entrée dans la queue
    const queuedJob = await db.models.JobQueue.create({
      jobName: cronJob.jobName,
      action: action,
      args: withTargetDate(action, args || null),
      requestedBy: userId,
      status: "pending",
      createdAt: new Date(),
    });

    console.log(`Job queued: ${cronJob.jobName} (Queue ID: ${queuedJob.id})`);

    res.json({
      message: "Job queued successfully, waiting for bot to process",
      queueId: queuedJob.id,
      jobName: cronJob.jobName,
      estimatedDelay: "5-10 seconds",
    });
  } catch (error) {
    console.error("Error requesting job:", error);
    res.status(500).json({ error: error.message });
  }
});

// Obtenir le statut d'un job dans la queue
router.get("/queue/:id", async (req, res) => {
  const db = getDB();
  const { id } = req.params;

  try {
    const queuedJob = await db.models.JobQueue.findByPk(id);

    if (!queuedJob) {
      res.status(404).json({ error: "Queued job not found" });
      return;
    }

    res.json(queuedJob);
  } catch (error) {
    console.error("Error fetching queued job:", error);
    res.status(500).json({ error: error.message });
  }
});

// Réinitialiser un job de la queue (le remet en statut "pending")
router.post("/queue/:id/reset", async (req, res) => {
  const db = getDB();
  const { id } = req.params;

  try {
    const queuedJob = await db.models.JobQueue.findByPk(id);

    if (!queuedJob) {
      res.status(404).json({ error: "Queued job not found" });
      return;
    }

    if (queuedJob.status === "completed" || queuedJob.status === "failed") {
      res.status(400).json({
        error: "Cannot reset a job that is completed or failed",
      });
      return;
    }

    await queuedJob.update({
      status: "pending",
      startedAt: null,
      completedAt: null,
      error: null,
    });

    console.log(`Job reset to pending: ${queuedJob.jobName} (ID: ${queuedJob.id})`);

    res.json(queuedJob);
  } catch (error) {
    console.error("Error resetting queued job:", error);
    res.status(500).json({ error: error.message });
  }
});

// Supprimer un job de la queue
router.delete("/queue/:id", async (req, res) => {
  const db = getDB();
  const { id } = req.params;

  try {
    const queuedJob = await db.models.JobQueue.findByPk(id);

    if (!queuedJob) {
      res.status(404).json({ error: "Queued job not found" });
      return;
    }

    if (queuedJob.status === "completed" || queuedJob.status === "failed") {
      res.status(400).json({
        error: "Cannot delete a job that is completed or failed",
      });
      return;
    }

    await queuedJob.destroy();

    console.log(`Job deleted: ${queuedJob.jobName} (ID: ${id})`);

    res.json({ message: "Job deleted successfully" });
  } catch (error) {
    console.error("Error deleting queued job:", error);
    res.status(500).json({ error: error.message });
  }
});

// Obtenir tous les jobs en attente dans la queue
router.get("/queue", async (req, res) => {
  const db = getDB();
  try {
    const { status, limit = 50 } = req.query;

    const where = status ? { status } : {};

    const queuedJobs = await db.models.JobQueue.findAll({
      where,
      order: [["id", "DESC"]],
      limit: parseInt(limit),
    });

    res.json(queuedJobs);
  } catch (error) {
    console.error("Error fetching job queue:", error);
    res.status(500).json({ error: error.message });
  }
});
// SSE for cron job status
router.get("/status", async (req, res) => {
  const db = getDB();
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");

  console.log("Client connected via SSE for cron job status");
  res.write('data: {"type":"connected","message":"SSE connected"}\n\n');

  // Fonction pour envoyer l'état actuel
  const sendStatus = async () => {
    try {
      // Envoyer la liste complète des cron jobs
      const allCronJobs = await db.models.CronJobs.findAll();
      const cronJobsData = allCronJobs.map((job) => ({
        name: job.jobName,
        action: job.action,
        enabled: job.enabled,
        cronExpression: job.cronExpression,
        actualState: job.actualState,
        lastRun: job.lastRun,
        lastLog: job.lastLog,
      }));

      const cronData = JSON.stringify({
        type: "cronJobStatus",
        jobs: cronJobsData,
        timestamp: new Date().toISOString(),
      });
      res.write(`data: ${cronData}\n\n`);

      // Envoyer aussi les jobs en queue
      const queueJobs = await db.models.JobQueue.findAll({
        order: [["createdAt", "DESC"]],
        limit: 50,
      });

      queueJobs.forEach((job) => {
        const queueData = JSON.stringify({
          type: "jobQueueStatus",
          job: {
            id: job.id,
            jobName: job.jobName,
            action: job.action,
            status: job.status,
            createdAt: job.createdAt,
            startedAt: job.startedAt,
            completedAt: job.completedAt,
            error: job.error,
          },
          timestamp: new Date().toISOString(),
        });
        res.write(`data: ${queueData}\n\n`);
      });
    } catch (error) {
      console.error("Error sending SSE status:", error);
    }
  };

  // Envoyer l'état initial
  await sendStatus();

  // Envoyer l'état toutes les secondes
  const interval = setInterval(sendStatus, 1000);

  req.on("close", () => {
    console.log("Client disconnected from SSE for cron job status");
    clearInterval(interval);
  });
});

// Start manually a cron job with custom arguments (passe par la queue)
router.post("/start", async (req, res) => {
  const db = getDB();
  const { action, args, userId } = req.body;

  if (!action) {
    res.status(400).json({ error: "Action is required" });
    return;
  }

  try {
    const cronJob = await db.models.CronJobs.findOne({
      where: { action },
    });

    if (!cronJob) {
      res.status(404).json({ error: "Cron job not found" });
      return;
    }

    console.log(`Manual execution requested for: ${cronJob.jobName}`, args);

    const queuedJob = await db.models.JobQueue.create({
      jobName: cronJob.jobName,
      action: action,
      args: withTargetDate(action, { ...(args || {}), retryCount: 0 }),
      requestedBy: userId || null,
      scheduledFor: null,
    });

    console.log(`Job queued for manual execution: ${cronJob.jobName} (Queue ID: ${queuedJob.id})`);

    res.json({
      message: `Cron job ${cronJob.jobName} queued successfully`,
      queueId: queuedJob.id,
      action,
      args,
    });
  } catch (error) {
    console.error("Error starting cron job:", error);
    res.status(500).json({ error: error.message });
  }
});

// Télécharger le dernier PDF KPI généré
router.get("/download-latest-kpi", async (req, res) => {
  const db = getDB();
  try {
    const fs = await import("fs");
    const path = await import("path");

    const outputDir = path.default.join(process.cwd(), "storage", "prints");

    // Vérifier que le dossier existe
    if (!fs.default.existsSync(outputDir)) {
      res.status(404).json({ error: "No KPI reports directory found" });
      return;
    }

    // Lister tous les fichiers KPI_Report_*.pdf
    const files = fs.default
      .readdirSync(outputDir)
      .filter((file) => file.startsWith("KPI_Report_") && file.endsWith(".pdf"))
      .map((file) => ({
        name: file,
        path: path.default.join(outputDir, file),
        mtime: fs.default.statSync(path.default.join(outputDir, file)).mtime,
      }))
      .sort((a, b) => b.mtime - a.mtime); // Tri par date décroissante

    if (files.length === 0) {
      res.status(404).json({ error: "No KPI reports found" });
      return;
    }

    const latestFile = files[0];

    console.log(`Downloading latest KPI report: ${latestFile.name}`);

    res.download(latestFile.path, latestFile.name, (err) => {
      if (err) {
        console.error("Error downloading file:", err);
        if (!res.headersSent) {
          res.status(500).json({ error: "Error downloading file" });
        }
      }
    });
  } catch (error) {
    console.error("Error downloading KPI report:", error);
    res.status(500).json({ error: error.message });
  }
});

// Test router command
router.get("/test", (req, res) => {
  global.sendCommandToFrontend("router", { path: "faillures-charts" });
  res.json({ message: "Cron routes are working!" });
});

export default router;
