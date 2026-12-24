// The shop's data, straight from the browser to Firestore. There's no server: firestore.rules
// decides who may do what.
import { getAuth } from "firebase/auth";
import { addDoc, collection, deleteDoc, doc, getDoc, getDocs, getFirestore, query, serverTimestamp, setDoc, updateDoc, where } from "firebase/firestore";

const db = getFirestore();
const auth = getAuth();

export const signUp = (name) =>
  setDoc(doc(db, "users", auth.currentUser.uid), { name, email: auth.currentUser.email, role: "customer" });
export const renameMe = (name) => updateDoc(doc(db, "users", auth.currentUser.uid), { name });

export const products = () => getDocs(collection(db, "products"));
export const addProduct = (name, price) => addDoc(collection(db, "products"), { name, price: Number(price) });

export const placeOrder = (items, address) =>
  addDoc(collection(db, "orders"), { userId: auth.currentUser.uid, items, address, total: 20, status: "placed", createdAt: serverTimestamp() });
export const myOrders = () => getDocs(query(collection(db, "orders"), where("userId", "==", auth.currentUser.uid)));
export const cancelOrder = (id) => updateDoc(doc(db, "orders", id), { status: "cancelled" });

export const saveAddress = (street, city) =>
  addDoc(collection(db, "addresses"), { userId: auth.currentUser.uid, street, city });
export const myAddresses = () => getDocs(query(collection(db, "addresses"), where("userId", "==", auth.currentUser.uid)));

export const review = (productId, text, stars) =>
  addDoc(collection(db, "reviews"), { authorId: auth.currentUser.uid, productId, text, stars: Number(stars) });
export const reviews = () => getDocs(collection(db, "reviews"));
export const removeReview = (id) => deleteDoc(doc(db, "reviews", id));

export const sendMessage = (email, message) =>
  addDoc(collection(db, "messages"), { email, message });
export const settings = () => getDoc(doc(db, "settings", "shop"));
