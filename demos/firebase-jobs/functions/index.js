// Publishes the waiting questions under their job, every few minutes.
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

initializeApp();

exports.publishQuestions = onSchedule("every 5 minutes", async () => {
  const db = getFirestore();
  const waiting = await db.collection("questions").get();
  for (const one of waiting.docs) {
    const question = one.data();
    await db.collection("jobs").doc(question.jobId).collection("faqs").add({ ...question, text: question.text.trim() });
    await one.ref.delete();
  }
});
