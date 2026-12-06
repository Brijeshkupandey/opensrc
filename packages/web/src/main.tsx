import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AskSafeApp, createRestClient } from "@asksafe/react";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AskSafeApp client={createRestClient()} />
  </StrictMode>,
);
