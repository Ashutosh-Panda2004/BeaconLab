pipeline {
  agent any

  options {
    timestamps()
    disableConcurrentBuilds()
    timeout(time: 20, unit: 'MINUTES')
  }

  stages {
    stage('Install') {
      steps {
        sh 'node --version && npm --version && npm ci'
      }
    }
    stage('Unit and API tests') {
      steps {
        sh 'npm test'
      }
    }
    stage('Browser tests') {
      steps {
        sh 'npx playwright install --with-deps chromium'
        sh 'CI=true npm run test:e2e'
      }
      post {
        always {
          junit allowEmptyResults: true, testResults: 'test-results/junit.xml'
          archiveArtifacts allowEmptyArchive: true, artifacts: 'playwright-report/**,test-results/**'
        }
      }
    }
    stage('Container build') {
      steps {
        sh 'docker build -t beaconlab:${BUILD_NUMBER} .'
      }
    }
  }

  post {
    failure {
      echo 'BeaconLab pipeline failed. Check the archived Playwright trace and JUnit report first.'
    }
  }
}
