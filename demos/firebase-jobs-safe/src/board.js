// The job board's data, straight from the browser to Firestore.
import { getAuth } from "firebase/auth";
import { addDoc, collection, doc, getDocs, getFirestore, query, updateDoc, where } from "firebase/firestore";

const db = getFirestore();
const auth = getAuth();

export const jobs = () => getDocs(collection(db, "jobs"));
export const postJob = (title, pay) => addDoc(collection(db, "jobs"), { ownerId: auth.currentUser.uid, title, pay: Number(pay) });
export const renameJob = (id, title) => updateDoc(doc(db, "jobs", id), { title });

export const ask = (jobId, text) => addDoc(collection(db, "questions"), { askerId: auth.currentUser.uid, jobId, text });
export const myQuestions = () => getDocs(query(collection(db, "questions"), where("askerId", "==", auth.currentUser.uid)));
export const faqs = (jobId) => getDocs(collection(db, "jobs", jobId, "faqs"));
/** What a FAQ says on the page. Staff add the answers. */
export const faqText = (faq) => (faq.answer ? `${faq.text} ${faq.answer} (answered by ${faq.answeredBy})` : faq.text);
