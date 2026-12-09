import { getDB } from "../database.js";

// Transforme une erreur de connexion/requête (Sequelize, oracledb, mariadb)
// en message lisible. JSON.stringify(error) renvoie "{}" pour une Error : on
// remonte donc explicitement le nom, le message, les codes driver (ORA-/NJS-,
// errno, code) et la cause d'origine (error.parent / error.original / cause).
export function formatDbError(error) {
  if (!error) return "Unknown error";
  if (typeof error !== "object") return String(error);

  const parts = [];
  const seen = new Set();
  let current = error;
  let depth = 0;

  while (current && typeof current === "object" && !seen.has(current) && depth < 5) {
    seen.add(current);
    const codes = [current.code, current.errorNum && `errorNum=${current.errorNum}`, current.errno && `errno=${current.errno}`, current.sqlState && `sqlState=${current.sqlState}`]
      .filter(Boolean)
      .join(", ");
    const label = current.name && current.name !== "Error" ? `${current.name}: ` : "";
    const line = `${label}${current.message || "(no message)"}${codes ? ` [${codes}]` : ""}`;
    if (!parts.includes(line)) parts.push(line);
    current = current.parent || current.original || current.cause;
    depth++;
  }

  return parts.join(" <- caused by: ");
}

export function updateJob(data = {}, jobName) {
  return new Promise((resolve, reject) => {
    const db = getDB();
    db.models.CronJobs.findOne({
      where: {
        action: jobName,
      },
    })
      .then((job) => {
        if (job) {
          job.update({ ...data }).then(() => {
            resolve(job);
          });
        } else {
          db.models.CronJobs.create({
            action: jobName,
            ...data,
          }).then((job) => {
            resolve(job);
          });
        }
      })
      .catch((error) => {
        console.error("Error updating job:", error);
        reject(error);
      });
  });
}
